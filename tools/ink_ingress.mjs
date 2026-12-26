// Verify signed stock-scoped TLS ingress before atomically publishing endpoint changes.
import fs from 'node:fs';
import path from 'node:path';
import {X509Certificate,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {getAddress} from '../app/vendor/ethers-6.17.0.js';
import {requireDeploymentReady} from '../app/chain-config.js';
import {relayOrigin} from './admission.mjs';
import {getPrivateChallenge} from './admission_private.mjs';
const check=(ok,message)=>{if(!ok)throw Error(message)};

export async function verifyInkIngress({file,routes={},activate=false}){
  const original=fs.readFileSync(file,'utf8'),manifest=JSON.parse(original);
  check([57073,31337,31338].includes(manifest.chainId),'Unapproved ingress chain.');
  const publicRelay=manifest.chainId===57073;
  if(publicRelay && activate)requireDeploymentReady();
  const symbols=Object.keys(manifest.markets??{});
  check(symbols.length>0 && Object.keys(routes).every(s=>symbols.includes(s)),'Unknown or empty ingress release.');
  const results=[];
  for(const symbol of symbols){
    const entry=manifest.markets[symbol],pin=new X509Certificate(entry.certificate).fingerprint256;
    check(entry.referenceType==='ink-hybrid-v1' && entry.marketId && entry.referenceOracle && entry.feedId,
      'Only native Ink stock releases are supported.');
    check(!entry.certificateFingerprint || entry.certificateFingerprint===pin,'Certificate fingerprint mismatch.');
    const relayUrl=relayOrigin(routes[symbol]??entry.operatorRelayUrl,publicRelay).origin;
    const started=performance.now();
    const {body}=await getPrivateChallenge({url:entry.operatorUrl,relayUrl,publicRelay,certificate:entry.certificate,
      chainId:manifest.chainId,market:entry.market,marketId:entry.marketId,upcoming:true});
    check(body.settler===getAddress(entry.operator) && body.runtimeHash===entry.runtimeHash && body.operator===pin,
      'Ingress signer, runtime or certificate differs from release.');
    // A verifier clock slightly behind the server may enter the permitted
    // window a moment later. Never wait beyond the signed batch's lifetime.
    const lead=body.issuedAt-Date.now()-1000;
    if(lead>0 && lead<=1000) await new Promise(resolve=>setTimeout(resolve,lead+5));
    check(performance.now()-started<body.closesAt-body.issuedAt,'Ingress challenge round trip exceeded its lifetime.');
    check(body.issuedAt<=Date.now()+1000 && body.issuedAt>Date.now()-10000 && body.closesAt>Date.now(),
      'Ingress challenge is no longer current.');
    entry.operatorRelayUrl=relayUrl;entry.certificateFingerprint=pin;
    results.push({symbol,chainId:body.chainId,market:body.market,marketId:body.marketId,relayUrl,certificateFingerprint:pin});
  }
  if(activate){
    const lock=file+'.lock',tmp=file+'.'+randomUUID()+'.tmp';
    fs.mkdirSync(lock,{mode:0o700});
    try {
      check(fs.readFileSync(file,'utf8')===original,'Manifest changed during ingress verification.');
      fs.writeFileSync(tmp,JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o644});
      fs.renameSync(tmp,file);
    } finally {fs.rmSync(tmp,{force:true});fs.rmdirSync(lock)}
  }
  return {status:activate?'published':'checked',routes:results};
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try {
    const {values}=parseArgs({options:{manifest:{type:'string'},routes:{type:'string'},activate:{type:'boolean'}}});
    check(values.manifest,'Supply --manifest FILE and optional --routes JSON_FILE.');
    console.log(JSON.stringify(await verifyInkIngress({file:values.manifest,
      routes:values.routes?JSON.parse(fs.readFileSync(values.routes,'utf8')):{},activate:!!values.activate}),null,2));
  } catch(error){console.error(error.message);process.exitCode=1}
}
