import fs from 'node:fs'
import {keccak256} from '../app/vendor/ethers-6.17.0.js'

const artifact = name => JSON.parse(fs.readFileSync(new URL('../protocol/out/'+name+'.sol/'+name+'.json',import.meta.url)))
const hub = artifact('InkStockHub')
const receiver = artifact('InkReferenceReceiver')
const account = artifact('InkStockRiskAccount')
const runtime=account.deployedBytecode
const immutables=Object.values(runtime.immutableReferences).flat()
if (!immutables.length || !runtime.object.startsWith('0x')) throw Error('Incomplete account artifact')
const risk = {abi:account.abi,bytecode:account.bytecode.object,runtimeLength:runtime.object.length,
  immutables,templateHash:keccak256(runtime.object)}
fs.writeFileSync(new URL('../app/ink-contracts.json',import.meta.url), JSON.stringify({market:hub.abi,risk,receiver:receiver.abi,spotReceiver:artifact('InkSpotReceiver').abi},null,2)+'\n')
