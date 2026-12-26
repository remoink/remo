// Disposable loopback fixture for the Ink desk. Never points at a public RPC.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:net';
import {spawn, execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {AbiCoder, ZeroAddress, ContractFactory, Interface, getAddress, keccak256, toQuantity} from '../app/vendor/ethers-6.17.0.js';
import {initPrivateOperator, startPrivateOperator} from './admission_private.mjs';

const original = fileURLToPath(new URL('../protocol/', import.meta.url));
const exec = promisify(execFile);
const chainId = 31337;
const referenceMaxAge = 60;

export async function waitForInkFixture(probe, description, timeout = 4000) {
    const deadline = performance.now() + timeout;
    do {
        const value = await probe();
        if (value) return value;
        await delay(30);
    } while (performance.now() < deadline);
    throw Error('Timed out waiting for ' + description + '.');
}

async function loopbackPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const {port} = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

export async function setupInkVenue(t, {stockDecimals = 18,spot=null,allMarkets=false} = {}) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'remo-ink-desk-'));
    const services=[];
    let anvil, exited, closePromise;
    function close() {
        closePromise ??= (async () => {
            try {
                await Promise.allSettled(services.map(s=>s.close()));
            } finally {
                if (anvil) {
                    anvil.kill();
                    await exited;
                }
                await fs.rm(tmp, {recursive:true, force:true});
            }
        })();
        return closePromise;
    }
    t?.after(close);
    try {
        // The signer accepts loopback development IDs only. Keep production bytecode and its 57073 guard untouched.
        const protocol=path.join(tmp,'protocol')
        await fs.mkdir(protocol)
        for(const name of ['src','test','foundry.toml']) await fs.cp(path.join(original,name),path.join(protocol,name),{recursive:true})
        const configSource=path.join(protocol,'src','InkAssets.sol')
        await fs.writeFile(configSource,(await fs.readFile(configSource,'utf8')).replace('CHAIN_ID = 57073','CHAIN_ID = 31337'))
        await exec('forge',['build','--offline'],{cwd:protocol,timeout:25000})
        const port = await loopbackPort();
        const rpcUrl = 'http://127.0.0.1:' + port;
        let launchError;
        anvil = spawn('anvil', ['--host','127.0.0.1','--port',String(port),'--chain-id',String(chainId),
            '--mnemonic-random','--silent'], {stdio:'ignore'});
        anvil.once('error', error => { launchError = error; });
        exited = new Promise(resolve => anvil.once('close', resolve));

        async function rpc(method, params = []) {
            const response = await fetch(rpcUrl, {method:'POST', redirect:'error', signal:AbortSignal.timeout(1500),
                headers:{'content-type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0', id:1, method, params})});
            if (!response.ok) throw Error('Anvil HTTP status ' + response.status);
            const reply = await response.json();
            if (reply.error) throw Object.assign(Error(method + ': ' + reply.error.message), {revertData:reply.error.data});
            if (!Object.hasOwn(reply, 'result')) throw Error(method + ' omitted its result.');
            return reply.result;
        }

        await waitForInkFixture(async () => {
            if (launchError) throw launchError;
            if (anvil.exitCode !== null) throw Error('Anvil exited during fixture startup.');
            try { return await rpc('eth_chainId') === toQuantity(chainId); }
            catch { return false; }
        }, 'loopback Anvil chain 31337');
        const accounts = (await rpc('eth_accounts')).map(getAddress);
        const [owner, seller, sponsor] = accounts;


        async function send(from, data, to) {
            const hash = await rpc('eth_sendTransaction', [{from, data, gas:'0xb71b00', ...(to ? {to} : {})}]);
            return waitForInkFixture(() => rpc('eth_getTransactionReceipt', [hash]), 'local transaction receipt', 1000);
        }

        function requireSuccess(receipt, operation) {
            if (receipt.status !== '0x1') throw Error(operation + ' reverted in the local fixture.');
            return receipt;
        }

        async function deploy(name, source, args = [], installAt) {
            const artifact = JSON.parse(await fs.readFile(path.join(protocol, 'out', source, name + '.json'), 'utf8'));
            // The browser deploys the reviewed account bytecode. Rebuilding it against
            // an Anvil-only Hub constant changes Solidity metadata and the pinned code hash.
            const bytecode=name==='InkStockRiskAccount'
              ? JSON.parse(await fs.readFile(new URL('../app/ink-contracts.json',import.meta.url))).risk.bytecode
              : artifact.bytecode.object
            const factory = new ContractFactory(artifact.abi, bytecode);
            const {data} = await factory.getDeployTransaction(...args);
            const receipt = requireSuccess(await send(owner, data), name + ' deployment');
            const address = getAddress(installAt || receipt.contractAddress);
            if(installAt) await rpc('anvil_setCode',[address,await rpc('eth_getCode',[receipt.contractAddress,'latest'])]);
            const abi = new Interface(artifact.abi);
            return {
                address, abi, block:Number(receipt.blockNumber),tx:receipt.transactionHash,
                async runtimeHash() { return keccak256(await rpc('eth_getCode', [address, 'latest'])); },
                async read(method, args = []) {
                    const result = await rpc('eth_call', [{to:address, data:abi.encodeFunctionData(method, args)}, 'latest']);
                    return abi.decodeFunctionResult(method, result);
                },
                async write(method, args = [], from = owner) {
                    const result = await send(from, abi.encodeFunctionData(method, args), address);
                    return requireSuccess(result, name + '.' + method);
                }
            };
        }

        const cat=JSON.parse(await fs.readFile(new URL('../app/private-stock-catalog.json',import.meta.url)))
        const {feedId,verifier}=cat.markets.NVDA
        const token=(underlying,precision,at)=>deploy('InkMarketTokenFixture','InkStockHub.t.sol',[underlying,precision],at)
        const cash=await token(ZeroAddress,6,cat.quote)
        const auth=await deploy('VerifierFixture','InkReference.t.sol',[],verifier)
        const refs=JSON.parse(await fs.readFile(new URL('../app/chain-config.json',import.meta.url))).settlementReference
        await deploy('SequencerFixture','InkReference.t.sol',[],refs.sequencer)
        const rate=await deploy('CashUsdFixture','InkReference.t.sol',[],refs.usdcUsd)
        const feeds=[],assets=[],tokens={},direct={}
        for(const [symbol,profile] of Object.entries(cat.markets)){
            const underlying=await token(ZeroAddress,18,spot?profile.underlying:undefined)
            const wrapper=await token(underlying.address,stockDecimals,spot?profile.base:undefined)
            if(spot){
                // anvil_setCode copies runtime only. Initialize storage separately.
                await wrapper.write('setAsset',[underlying.address])
                await wrapper.write('setRate',[profile.assetsPerShare])
                if(refs.direct[symbol]){
                    direct[symbol]=await deploy('CashUsdFixture','InkReference.t.sol',[],refs.direct[symbol])
                    await direct[symbol].write('set',[10000000000,1])
                }
            }
            tokens[symbol]={underlying,wrapper}
            feeds.push([wrapper.address,underlying.address,profile.feedId,18])
            assets.push([wrapper.address,underlying.address,await wrapper.runtimeHash(),stockDecimals])
        }
        const {underlying:raw,wrapper:stock}=tokens.NVDA,marketId=stock.address
        const receiver=spot?await deploy('InkSpotReceiver','InkSpotReceiver.sol',
            [auth.address,rate.address,feeds,spot.reporter,spot.witness]):
            await deploy('InkReferenceReceiver','InkReferenceReceiver.sol',[auth.address,rate.address,referenceMaxAge,feeds])
        const head = () => rpc('eth_getBlockByNumber', ['latest', false])
        async function publishReference(priceMicros=100_000_000n) {
            const observedAt=BigInt((await head()).timestamp)
            await rate.write('set',[100000000n,observedAt])
            const verified=AbiCoder.defaultAbiCoder().encode(
              ['bytes32','uint32','uint32','uint192','uint192','uint32','uint64','int192','uint32','int192','int192','uint32','int192'],
              [feedId,observedAt,observedAt,0,0,observedAt+300n,observedAt*1000000000n,priceMicros*10n**12n,2,10n**18n,0,0,0])
            await auth.write('accept',[verified])
            await receiver.write('submitReport',[marketId,'0x617574686f72697a6564'])
            return {priceMicros, observedAt,sequence:observedAt}
        }
        const stateDir = path.join(tmp, 'operator');
        const {operator, certificate:certPath} = initPrivateOperator(stateDir);
        const certificate = await fs.readFile(certPath, 'utf8');
        const identities = {NVDA:{stateDir,operator,certificate}};
        if(allMarkets){
            if(!spot)throw Error('All-market demo requires the spot receiver')
            for(const symbol of Object.keys(tokens)){
                if(symbol==='NVDA')continue
                const dir=path.join(tmp,'operator-'+symbol)
                const fresh=initPrivateOperator(dir)
                identities[symbol]={stateDir:dir,operator:fresh.operator,certificate:await fs.readFile(fresh.certificate,'utf8')}
            }
        }
        const signers=Object.keys(tokens).map(s=>identities[s]?.operator??operator)
        const hub = await deploy('InkStockHub', 'InkStockHub.sol', [
            [cash.address, ZeroAddress, await cash.runtimeHash(),6], receiver.address, referenceMaxAge, assets.map((asset,i)=>[asset,signers[i]])
        ]);
        if(Number((await receiver.read('supportedStockCount'))[0])!==Object.keys(cat.markets).length) throw Error('Incomplete feed set')
        for (const [i,[asset]] of assets.entries()) if ((await hub.read('operator',[asset]))[0]!==getAddress(signers[i])) throw Error('Market missing')
        const firstReference = spot?null:await publishReference();
        const market = hub.address;
        const runtimeHash = await hub.runtimeHash();
        const release = {chainId, market, marketId, block:hub.block,tx:hub.tx,operator, runtimeHash, base:marketId, quote:cash.address,
            certificate, ...(spot?{spot}:{}), referenceType:'ink-hybrid-v1', feedId, underlying:raw.address, referenceOracle:receiver.address, referenceMaxAge};
        const spool = path.join(tmp, 'sponsor');
        for (const directory of [spool, path.join(spool, 'jobs'), path.join(spool, 'results')])
            await fs.mkdir(directory, {mode:0o700});
        const referenceDemandDir=path.join(tmp,'reference-demand');
        await fs.mkdir(referenceDemandDir,{mode:0o700});
        const markets={}
        for(const [symbol,identity] of Object.entries(identities)){
            const {wrapper,underlying}=tokens[symbol]
            const row={...release,operator:identity.operator,certificate:identity.certificate,base:wrapper.address,
                marketId:wrapper.address,underlying:underlying.address,feedId:cat.markets[symbol].feedId}
            const service=await startPrivateOperator({stateDir:identity.stateDir,local:row,rpc:rpcUrl,privateSpool:spool,referenceDemandDir,
                holderConfigPath:path.join(tmp,'no-holder-binding.json')})
            services.push(service)
            markets[symbol]={...row,operatorUrl:service.url}
        }
        const manifest=markets.NVDA
        const local = path.join(tmp, 'private-markets.json');
        await fs.writeFile(local, JSON.stringify({chainId, markets}), {mode:0o600});

        return {
            tmp, local, manifest, markets, rpc, rpcUrl, send, deploy, head, close, accounts, owner, seller, sponsor, operator, tokens, rate, direct,
            market, marketId, hub, stock, cash, receiver, spool, referenceDemandDir,referenceMaxAge,
            firstReference, publishReference,
            write:(method, args, from) => hub.write(method, [marketId, ...args], from)
        };
    } catch (error) {
        await close();
        throw error;
    }
}
