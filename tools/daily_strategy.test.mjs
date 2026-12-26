import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {dailySchema,listStrategies,modifyStrategy,tickStrategy} from './daily_strategy.mjs';

const day=86400;
function spec(startAt,days=3) {
    return {id:randomUUID(),version:'1',side:'buy',lots:'1',limitPriceMicros:'1000000',startAt:String(startAt),days:String(days)};
}

test('daily UTC slots skip downtime and pauses, keep the original term and reconcile a journal before applying grace',async t=>{
    const epoch=1800000000;
    t.mock.timers.enable({apis:['Date'],now:epoch*1000});
    const clock=seconds=>t.mock.timers.setTime((epoch+seconds)*1000);
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    db.exec('CREATE TABLE signed_orders(id TEXT PRIMARY KEY);'+dailySchema);
    const binding={version:'1'},plan=spec(epoch,5);
    const change=(command,args=plan)=>modifyStrategy(db,command,args,binding,async()=>{});
    const signed=[];
    const tick=()=>tickStrategy(db,binding,async (slot,beforeSign)=>{
        beforeSign();signed.push(slot.requestId);
        db.prepare('INSERT INTO signed_orders VALUES(?)').run(slot.requestId);
    });
    const snapshot=()=>listStrategies(db,row=>({requestId:row.id})).strategies[0];
    await change('strategy-start');
    // Process was offline for two slots. The current slot is still within its grace period.
    clock(2*day+300);
    await tick();await tick();
    assert.equal(signed.length,1);
    assert.deepEqual(snapshot().runs.map(r=>[r.slot,r.state]),[[1,'skipped'],[2,'skipped'],[3,'submitted']]);
    await change('strategy-pause');
    clock(3*day+1);
    await change('strategy-resume');
    assert.equal(snapshot().nextAt,String(epoch+4*day));
    // Model a crash after the signed order was journaled and before slot completion.
    const lastId='folio-daily-'+plan.id+'-5';
    db.prepare('INSERT INTO signed_orders VALUES(?)').run(lastId);
    clock(5*day);
    await tick();
    assert.equal(signed.length,1);
    const done=snapshot();
    assert.equal(done.state,'completed');
    assert.equal(done.nextAt,null);
    assert.deepEqual(done.runs.slice(-2).map(r=>[r.slot,r.state]),[[4,'skipped'],[5,'submitted']]);
    await change('strategy-start');
    assert.equal(snapshot().state,'completed');
    assert.equal((await change('strategy-pause')).id,plan.id);
    await assert.rejects(change('strategy-resume'),/ended/);
    await assert.rejects(change('strategy-start',{...plan,lots:'2'}),/different instruction/);
    await assert.rejects(change('strategy-start',{...plan,id:randomUUID()}),/future/);
});

