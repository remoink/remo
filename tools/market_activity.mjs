import {readFile,writeFile,rename,rm} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {readInkActivity} from '../app/market-activity-core.js'
import {chainId as INK_CHAIN_ID, rpcUrl as INK_RPC_URL, chainConfig} from '../app/chain-config.js'

const root = new URL('../app/',import.meta.url)
const file = pathToFileURL(process.env.REMO_INK_ACTIVITY_FILE??'./state/public/market-activity.json')
const manifest = JSON.parse(await readFile(new URL('private-markets.json',root),'utf8'))
if (manifest.chainId!==INK_CHAIN_ID || chainConfig.status==='predeployment' || !Object.keys(manifest.markets??{}).length) {
  console.log('Skipped activity indexing: no active verified Ink market deployments.')
  process.exit(0)
}
let previous
try { previous = JSON.parse(await readFile(file,'utf8')) } catch (error) {
  if (error.code!=='ENOENT' && !(error instanceof SyntaxError)) throw error
}
const snapshot = await readInkActivity({manifest,previous,primary:INK_RPC_URL,timeoutMs:75000})
const tmp = new URL('.market-activity-'+randomUUID()+'.tmp',file)
try {
  await writeFile(tmp,JSON.stringify(snapshot)+'\n',{flag:'wx'})
  await rename(tmp,file)
} finally { await rm(tmp,{force:true}) }
console.log('Indexed '+Object.keys(snapshot.markets).length+' markets at observed block '+snapshot.blockNumber+' ('+new Date(snapshot.asOf*1000).toISOString()+')')
