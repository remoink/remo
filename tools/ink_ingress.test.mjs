import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {verifyInkIngress} from './ink_ingress.mjs';
import {setupInkVenue} from './ink_desk_fixture.mjs';

test('Native TLS ingress verifies the exact chain, stock, operator and certificate before publishing',async t=>{
  const f=await setupInkVenue(t);
  const file=path.join(f.tmp,'ingress.json');
  await fs.writeFile(file,JSON.stringify({chainId:31337,markets:{NVDA:f.manifest}}));
  const routes={NVDA:f.manifest.operatorUrl};
  const result=await verifyInkIngress({file,routes,activate:true});
  assert.equal(result.routes[0].marketId,f.marketId);
  assert.equal(JSON.parse(await fs.readFile(file)).markets.NVDA.operatorRelayUrl,routes.NVDA);
  const wrong={...f.manifest,runtimeHash:'0x'+'01'.repeat(32)};
  await fs.writeFile(file,JSON.stringify({chainId:31337,markets:{NVDA:wrong}}));
  await assert.rejects(verifyInkIngress({file,routes}),/differs/);
  await assert.rejects(verifyInkIngress({file,routes:{SPY:routes.NVDA}}),/Unknown/);
});
