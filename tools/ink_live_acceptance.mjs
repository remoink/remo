import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
const {startLocalDesk}=await import(process.cwd()+'/tools/ink_local_desk.mjs')
const {publicQuote}=await import(process.cwd()+'/tools/ink_public_quotes.mjs')
const {markets}=JSON.parse(await readFile('app/private-stock-catalog.json','utf8'))

const symbols=process.argv.length>2?process.argv.slice(2):Object.keys(markets)
assert.ok(symbols.length && symbols.every(s=>Object.hasOwn(markets,s)))
const desk=await startLocalDesk()
try{
  assert.equal(desk.state('NVDA').markets,14)
  let t=0
  for(const s of symbols){
    try{
      if(Date.now()-t<10800)await delay(10800-(Date.now()-t))
      const before=desk.state(s)
      assert.equal(before.chainId,31337)
      let price
      for(let attempt=0;attempt<2&&!price;attempt++){
        if(attempt)await delay(4200)
        price=(await publicQuote(s)).spot?.price?.toFixed(4)
      }
      assert.ok(price,'no midpoint')
      const a=await desk.submit(s,{side:'buy',lots:'1',price})
      assert.equal(a.pending.side,'buy')
      assert.equal(a.updates,before.updates)
      t=Date.now()
      const b=await desk.submit(s,{side:'sell',lots:'1',price})
      assert.equal(b.fills,before.fills+1,b.error)
      assert.equal(b.last.lots,'1')
      await desk.redeem(s)
      console.log('OK',s,price,b.last.price,b.updates-before.updates,b.last.txHash)
    }catch(e){process.exitCode=1;console.log('FAIL',s,e.message.slice(0,95))}
  }
}finally{await desk.close()}
