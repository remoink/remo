import {publicQuote} from './ink_public_quotes.mjs'
import {publishQuoteSnapshot} from './ink_quote_snapshot.mjs'
let nextRefresh=0
import http from 'node:http'
import {readFile,mkdir} from 'node:fs/promises'
import {extname,join} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {startRadar} from './holder_radar.mjs'
import {chainConfig, deploymentReady} from '../app/chain-config.js'
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import manifest from '../app/private-markets.json' with {type:'json'}

if(deploymentReady || manifest.chainId!==57073 || catalog.chainId!==57073 || Object.keys(manifest.markets).length)
  throw Error('Preview requires an inactive Ink release')
const root=fileURLToPath(new URL('../',import.meta.url))
const port=chainConfig.localWebPort, origin='http://127.0.0.1:'+port
const desk=process.argv.includes('--trade')?await (await import('./ink_local_desk.mjs')).startLocalDesk():null
const stateDir=join(homedir(),'Library','Caches','remo-ink-preview')
const tokenFile=join(root,'app/holder-utility.json')
await mkdir(stateDir,{recursive:true,mode:0o700})
const radar=await startRadar({stateDir,origin,port:50276,secure:false,
  tokenFile,data:desk?.radarData??{symbols:Object.keys(catalog.markets),snapshot:async()=>{throw Error('Local desk is offline')}}})
const types={'.mp4':'video/mp4','.js':'text/javascript','.html':'text/html','.json':'application/json','.css':'text/css','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2','.zip':'application/zip','.webp':'image/webp','.ico':'image/x-icon','.jpg':'image/jpeg'}
const server=http.createServer(async (req,res)=>{
  const stop=status=>{res.writeHead(status);res.end()}
  if(req.headers.host!=='127.0.0.1:'+port)return stop(403)
  const url=new URL(req.url,origin)
  if(url.origin!==origin) return stop(403)
  if(url.pathname.startsWith('/api/radar/')){
    const {cookie,origin:caller,'content-type':mime}=req.headers
    const headers={...(cookie?{cookie}:{}),...(caller?{origin:caller}:{}),...(mime?{'content-type':mime}:{})}
    const proxied=http.request(radar.url+url.pathname+url.search,{method:req.method,headers},r=>{
      res.writeHead(r.statusCode,r.headers);r.pipe(res)
    })
    proxied.on('error',()=>stop(502))
    req.pipe(proxied)
    return
  }
  if(desk && url.pathname==='/api/ink/demo'){
    const symbol=url.searchParams.get('symbol')
    if(!Object.hasOwn(catalog.markets,symbol))return stop(404)
    let result
    if(req.method==='GET')result=desk.state(symbol)
    else if(req.method==='POST'){
      if(req.headers.origin!==origin || req.headers['content-type']!=='application/json')return stop(403)
      try{
        let body=''
        for await(const part of req){body+=part;if(body.length>512)return stop(413)}
        result=await desk.submit(symbol,JSON.parse(body))
      }catch{return stop(400)}
    }else return stop(405)
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'})
    return res.end(JSON.stringify(result))
  }
  if(!['GET','HEAD'].includes(req.method))return stop(405)
  if(url.pathname==='/api/ink/quote'){
    const symbol=url.searchParams.get('symbol')
    if(!Object.hasOwn(catalog.markets,symbol))return stop(404)
    const data=await publicQuote(symbol)
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'})
    return res.end(JSON.stringify(data))
  }
  if(url.pathname==='/app/underlying-quotes.json' && Date.now()>=nextRefresh){
    nextRefresh=Date.now()+120000
    publishQuoteSnapshot(join(root,'app/underlying-quotes.json')).catch(()=>{})
  }
  if(url.pathname==='/app'){res.writeHead(308,{Location:'/app/'+url.search});return res.end()}
  const path=url.pathname.endsWith('/')?url.pathname+'index.html':url.pathname
  const type=types[extname(path)]
  if(!type || !/^\/(?:index\.html|styles\.css|home\.js|(?:assets|app)\/[\w./-]+)$/.test(path) || path.includes('..'))return stop(404)
  try{
    const body=await readFile(path==='/app/holder-utility.json'?tokenFile:join(root,path))
    const headers={'Content-Type':type,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Length':body.length}
    if(type==='video/mp4'){
      headers['Accept-Ranges']='bytes'
      if(req.headers.range){
        const parts=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range)
        const first=Number(parts?.[1]),last=parts?.[2]?Math.min(Number(parts[2]),body.length-1):body.length-1
        if(!Number.isSafeInteger(first)||first>last){
          res.writeHead(416,{'Content-Range':'bytes */'+body.length})
          return res.end()
        }
        res.writeHead(206,{...headers,'Content-Length':last-first+1,'Content-Range':'bytes '+first+'-'+last+'/'+body.length})
        return res.end(body.subarray(first,last+1))
      }
    }
    res.writeHead(200,headers)
    res.end(body)
  }catch{return stop(404)}
})
server.listen(port,'127.0.0.1',()=>console.log('REMO Ink preview',origin))
if(desk)for(const signal of ['SIGTERM','SIGINT'])process.once(signal,async()=>{
  server.close()
  await desk.close()
  process.exit(0)
})
