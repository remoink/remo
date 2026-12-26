import urllib.request as u,json,concurrent.futures
def fetch(url):return json.load(u.urlopen(u.Request(url,headers={'User-Agent':'Mozilla/5.0','Accept':'application/json'}),timeout=12))
base='https://api.xstocks.fi/api/v2/public/'
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
rpc='https://rpc-gel.inkonchain.com'
cash='0x2D270e6886d130D724215A266106e6832161EAEd'
def calls(rows):
 batch=[dict(id=i,jsonrpc='2.0',method=m,params=p) for i,(m,p) in enumerate(rows)]
 req=u.Request(rpc,data=json.dumps(batch).encode(),headers={'Content-Type':'application/json'})
 data={x['id']:x['result'] for x in json.load(u.urlopen(req,timeout=12))}
 return [data[i] for i in range(len(rows))]
def call(a,s):return ('eth_call',[{'to':a,'data':s},block])
def string(hex):return bytes.fromhex(hex[2:])[64:].rstrip(b'\0').decode()
chain,block=calls([('eth_chainId',[]),('eth_blockNumber',[])])
assert int(chain,16)==57073
symbol,dec=calls([call(cash,'0x95d89b41'),call(cash,'0x313ce567')])
assert string(symbol)=='USDC' and int(dec,16)==6
oracles={v['symbol']:v['metadata'] for v in fetch(base+'oracles?network=Ink&pageSize=100')['nodes'] if v['network']=='Ink' and v['managedBy']=='Chainlink' and v['metadata']['quoteAsset']=='USD' and v['metadata']['reportSchema']=='v10' and v['metadata']['decimals']==18}
assets={}
def page(n):
 return fetch(base+'assets?network=Ink&pageSize=100&page='+str(n))
with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
 for start in [14,16,12,10,8,6,4,2,0]:
  if set(oracles)<=assets.keys():break
  for data in pool.map(page,[start,start+1]):
   for v in data['nodes']:
    for d in v['deployments']:
     if d['network']=='Ink' and d['chainId']==57073 and v['symbol'] in oracles:assets[v['symbol']]=(v,d)
markets={}
for sym in sorted(oracles):
 v,d=assets[sym];a=d['address'];w=d.get('wrapperAddressV2');feed=oracles[sym]
 if not w or v['isTradingHalted']:
  print('Excluded',sym,w,v['isTradingHalted']);continue
 raw,wd,ws,ratio,rs,rd,verifier=calls([call(w,'0x38d52e0f'),call(w,'0x313ce567'),call(w,'0x95d89b41'),call(w,'0x07a2d13a'+format(10**18,'064x')),call(a,'0x95d89b41'),call(a,'0x313ce567'),('eth_getCode',[feed['verifierContract'],block])])
 print(sym,string(rs),string(ws),int(wd,16),int(ratio,16),v['logo'] if sym in ['HOODx','STRCx'] else '')
 assert int(raw,16)==int(a,16) and int(wd,16)==int(rd,16)==18 and int(ratio,16)>0 and string(rs)==sym and verifier!='0x'
 key=v['underlyingSymbol']
 assert key not in markets
 markets[key]=dict(name=v['name'],base=w,underlying=a,tokenSymbol=string(ws),issuer='xStocks',underlyingSymbol=key,decimals=18,feedId=feed['feedId'],verifier=feed['verifierContract'],assetsPerShare= str(int(ratio,16)),operator='',status='view-only')
assert markets
output=dict(chainId=57073,quote=cash,verifiedBlock=int(block,16),status='predeployment',markets=markets)
(ROOT/'app/private-stock-catalog.json').write_text(json.dumps(output,indent=2)+'\n')
