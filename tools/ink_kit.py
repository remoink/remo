from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import json
root=Path(__file__).resolve().parents[1]
names=['tools/'+f+'.mjs' for f in ('private_agent session_state daily_strategy agent_bridge admission_private private_sponsor admission reference_policy admission_limits').split()]
names+=['app/'+f for f in ('chain-config.js chain-config.json private-markets.json private-stock-catalog.json private-market-config.js private-hub-scope.js holder-utility.js holder-utility.json private-hub-contracts.json ink-contracts.json vendor/ethers-6.17.0.js vendor/ethers-LICENSE.md').split()]
release=json.loads((root/'app/private-markets.json').read_text())
config=json.loads((root/'app/chain-config.json').read_text())
active=config['status']=='active' and config['deployment']['ready']
if config['chainId']!=57073 or release['chainId']!=57073 or bool(release['markets'])!=active:
 raise ValueError('Inconsistent Ink release')
if active:
 import subprocess
 if not config['publicOrigin'] or config['publicOrigin']!=config['targetOrigin']:
  raise ValueError('Unverified public origin')
 subprocess.run(['node','--input-type=module','-e',"import {loadPrivateMarkets} from './tools/private_agent.mjs';loadPrivateMarkets()"],cwd=root,check=True)
origin=config['publicOrigin'] if active else 'http://127.0.0.1:'+str(config['localWebPort'])
status='REMO Ink.' if active else 'REMO Ink local preview. No live markets are enabled.'
with ZipFile(root/'app/agent-kit.zip','w',ZIP_DEFLATED) as z:
 for f in names:z.write(root/f,f)
 z.writestr('README.md',f'{status} Use Node 22.13 or later. Run node tools/agent_bridge.mjs for {origin}. Never enter a wallet seed or private key.')
