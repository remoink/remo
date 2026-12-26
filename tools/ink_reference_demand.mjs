// Private, authenticated demand hints. Browsing and public challenges never create them.
import fs from 'node:fs';
import path from 'node:path';
import {verify, X509Certificate} from 'node:crypto';
import {Contract, Interface, getAddress, keccak256,toQuantity} from '../app/vendor/ethers-6.17.0.js';
import {canonicalJson} from './admission.mjs';
import {verifyRiskAccount} from '../app/private-risk.js';
import {referenceOrderEligible} from './admission_private.mjs';
import {venueInterface} from '../app/private-hub-scope.js';
import {referenceUnavailable} from './reference_policy.mjs';

const check=(ok,message)=>{if(!ok)throw Error(message);};
const stamp=body=>Buffer.from('FOLIO-PRIVATE-OPERATOR/v1\n'+canonicalJson(body));
export const demandFilename=stock=>getAddress(stock).toLowerCase()+'.json';
function knownRiskCode(code,artifacts) {
    if(code.length!==artifacts.risk.runtimeLength)return false;
    const bytes=code.slice(2).split('');
    for(const {start,length} of artifacts.risk.immutables)bytes.fill('0',start*2,(start+length)*2);
    return keccak256('0x'+bytes.join(''))===artifacts.risk.templateHash;
}

export function readOperatorDemand({directory,markets,chainId,now=Date.now(),proofs=false}) {
    const folder=fs.lstatSync(directory);
    check(folder.isDirectory() && !(folder.mode&0o027),'Unsafe reference demand directory.');
    const stocks=[];
    for(const release of markets) {
        let fd;
        try {
            fd=fs.openSync(path.join(directory,demandFilename(release.marketId)),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
            const st=fs.fstatSync(fd);
            check(st.isFile() && st.uid===folder.uid && !(st.mode&0o027) && st.size<=64000,'Unsafe reference demand file.');
            const {body:b,signature}=JSON.parse(fs.readFileSync(fd,'utf8'));
            check(b?.format==='remo-reference-demand-v1' && b.chainId===chainId && b.market===getAddress(release.market) &&
                b.marketId===getAddress(release.marketId) && b.runtimeHash===release.runtimeHash &&
                b.settler===getAddress(release.operator) && b.operator===new X509Certificate(release.certificate).fingerprint256 &&
                Number.isSafeInteger(b.issuedAt) && Number.isSafeInteger(b.expiresAt) && b.issuedAt<=now+2000 &&
                b.expiresAt>b.issuedAt && b.expiresAt-b.issuedAt<=30_000 &&
                Number.isSafeInteger(b.closesAt) && Number.isSafeInteger(b.sealedAt) && b.closesAt<=b.sealedAt && b.sealedAt<=now &&
                Array.isArray(b.requests) && b.requests.length>0 && b.requests.length<=32 &&
                /^0x[0-9a-f]{64}$/.test(b.batchId) && b.requests.every(entry=>entry.order?.batchId===b.batchId) &&
                verify('sha256',stamp(b),release.certificate,Buffer.from(signature,'base64')),'Invalid reference demand attestation.');
            if(b.expiresAt>now)stocks.push(proofs?b:getAddress(release.marketId));
        } catch(error) {if(error.code!=='ENOENT')throw error;}
        finally {if(fd!==undefined)fs.closeSync(fd);}
    }
    return stocks;
}

export function createOrderDemand({provider,directory,markets,chainId,artifacts,clock=Date.now,matched=false}) {
    const abi=new Interface([
        'function riskAccount(address) view returns(bool)','function usedNonce(address,address,uint64,uint64) view returns(bool)',
        'function balanceOf(address) view returns(uint256,uint256,uint256,uint256)','function usedBatch(bytes32) view returns(bool)',
        'function mandateOf(address,address) view returns(uint64,bool,uint64,uint128,uint128,uint128,uint128)']);
    return async()=>{
        const proofs=readOperatorDemand({directory,markets,chainId,now:clock(),proofs:true});
        if(!proofs.length)return [];
        check(Number((await provider.getNetwork()).chainId)===chainId,'Order demand RPC network mismatch.');
        const block=await provider.getBlock('latest');
        check(block && Math.abs(block.timestamp*1000-clock())<90_000,'Order demand chain is not current.');
        const head={number:toQuantity(block.number),timestamp:toQuantity(block.timestamp),hash:block.hash},eligible=[];
        for(const proof of proofs) {
            const release=markets.find(row=>getAddress(row.marketId)===proof.marketId);
            check(keccak256(await provider.getCode(release.market,block.number))===release.runtimeHash,'Demand Hub runtime changed.');
            const reads=new Map();
            const net={...release,chainId,abi:venueInterface(abi,release.marketId),rpc:(method,params)=>{
                const key=JSON.stringify([method,params]);
                if(!reads.has(key))reads.set(key,provider.send(method,params).catch(error=>{
                    error.revertData=error.data??error.info?.error?.data;throw error;
                }));
                return reads.get(key);
            }};
            if(!await referenceUnavailable(net,head))continue;
            const valid=[];
            for(const entry of proof.requests) {
                if(proof.expiresAt<=clock())break;
                const order=entry.order;
                const batchWord=await net.rpc('eth_call',[{to:net.market,data:net.abi.encodeFunctionData('usedBatch',[order.batchId])},head.number]);
                if(net.abi.decodeFunctionResult('usedBatch',batchWord)[0])continue;
                let principal=getAddress(order.owner);
                const riskWord=await net.rpc('eth_call',[{to:net.market,data:net.abi.encodeFunctionData('riskAccount',[order.owner])},head.number]);
                if(net.abi.decodeFunctionResult('riskAccount',riskWord)[0]) {
                    if(!knownRiskCode(await provider.getCode(order.owner,block.number),artifacts))continue;
                    const owner=await new Contract(order.owner,['function owner() view returns(address)'],provider).owner({blockTag:block.number});
                    principal=getAddress(owner);
                    await verifyRiskAccount({address:order.owner,wallet:owner,read:provider,abi:artifacts,
                        release,venue:new Contract(release.market,artifacts.market,provider),blockTag:block.number});
                }
                if(await referenceOrderEligible(net,head,entry)) {
                    if(!matched){
                        eligible.push({marketId:proof.marketId,expiresAt:Math.min(proof.expiresAt,Number(order.expiry)*1000)});break;
                    }
                    valid.push({...order,owner:principal});
                }
            }
            // A single order, self-cross or unmarketable pair cannot wake the spot payer.
            if(matched && clock()-proof.sealedAt<60000) {
                const pairs=[];
                for(const buy of valid.filter(o=>o.buy))for(const sell of valid.filter(o=>!o.buy)){
                    if(buy.owner===sell.owner || getAddress(buy.agent)===getAddress(sell.agent) ||
                        BigInt(buy.limitPrice)<BigInt(sell.limitPrice))continue;
                    const expiresAt=Math.min(proof.expiresAt,Number(buy.expiry)*1000,Number(sell.expiry)*1000);
                    pairs.push({buy,sell,expiresAt});
                }
                if(pairs.length)eligible.push({marketId:proof.marketId,batchId:proof.batchId,pairs,
                    expiresAt:Math.max(...pairs.map(p=>p.expiresAt))});
            }
        }
        check((await provider.getBlock(block.number))?.hash===block.hash,'Order demand chain changed during validation.');
        const current=eligible.filter(proof=>proof.expiresAt>clock());
        return matched?current:current.map(proof=>proof.marketId);
    };
}
