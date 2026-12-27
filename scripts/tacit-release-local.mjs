import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { PublicReleaseLedger, replayPublicRelease } from '../src/tacit/release-ledger.ts';
import { SessionStorageAuthority } from '../src/tacit/journal.ts';

const out = resolve(process.argv[4] ?? 'evidence/tacit-g2/20261218-finish-c');
const mode = process.argv[2];
const owned = ['signer', 'release-ledger', 'journal', 'broadcast'].map((name) => `src/tacit/${name}.ts`);
async function hashes(paths) { const result = []; for (const path of paths) { const bytes = await readFile(path); result.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }); } return result; }
async function save(name, value) { await writeFile(resolve(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); }
const before = await hashes(owned);
if (mode === 'cleanup') {
  const record = JSON.parse(await readFile(resolve(out, 'profile.json'), 'utf8'));
  assert.ok(record.path.startsWith(resolve(tmpdir(), 'tacit-release-c-')));
  await rm(record.path, { recursive: true, force: true });
  await save('cleanup.json', { checkedAt: new Date().toISOString(), profileRemoved: true });
} else if (mode === 'replay') {
  const inputPath = resolve(process.argv[3] ?? resolve(out, 'public-inputs.json'));
  const input = JSON.parse(await readFile(inputPath, 'utf8'));
  if (process.argv[3]) {
    const result = await replayPublicRelease(input);
    await save('replay.json', { checkedAt: new Date().toISOString(), method: 'offline-canonical-public-operation-replay', ...result,
      input: relative(resolve('.'), inputPath), inputSha256: (await hashes([inputPath]))[0].sha256,
      before, after: await hashes(owned), limitation: 'Captured canonical public inputs only, no live chain refresh, signing, protected browser or accepted production storage claim' });
  } else {
  const records = new Map(); const lease = new SessionStorageAuthority().acquire();
  const caps = Object.fromEntries(Object.entries(input.caps).map(([key, value]) => [key, key === 'maxTransactions' ? value : BigInt(value)]));
  const ledger = new PublicReleaseLedger({ getItem: (key) => records.get(key) ?? null, setItem: (key, value) => records.set(key, value) }, input.scope, caps, lease.guard);
  for (const op of input.operations) {
    const tx = op.transaction;
    assert.equal(tx.hash, op.receipt.transactionHash); assert.equal(op.canonicalBlockHash, op.receipt.blockHash);
    const entry = ledger.reserve(op.operation, op.kind, { chainId: BigInt(tx.chainId).toString(), sender: tx.from, to: tx.to,
      nonce: BigInt(tx.nonce).toString(), value: BigInt(tx.value).toString(), gasLimit: BigInt(tx.gas).toString(), pricing: { type: 'legacy', gasPrice: BigInt(tx.gasPrice).toString() } }, tx.hash);
    ledger.validateReceipt(op.operation, op.receipt);
    await ledger.persist(op.operation, { status: op.receipt.status === '0x1' ? 'confirmed' : 'reverted', hash: tx.hash,
      reservationWei: entry.state.reservationWei, blockHash: op.receipt.blockHash, blockNumber: op.receipt.blockNumber,
      feeWei: (BigInt(op.receipt.gasUsed) * BigInt(op.receipt.effectiveGasPrice)).toString() });
  }
  ledger.assertConservation(input.balances.map((value) => ({ address: value.address, beforeWei: BigInt(value.beforeWei), afterWei: BigInt(value.afterWei) })));
  await save('replay.json', { checkedAt: new Date().toISOString(), method: 'offline-public-receipt-replay', operations: ledger.snapshot(), totals: Object.fromEntries(Object.entries(ledger.totals()).map(([k, v]) => [k, v.toString()])), conservation: true,
    input: 'public-inputs.json', inputSha256: (await hashes(['evidence/tacit-g2/20261218-finish-c/public-inputs.json']))[0].sha256,
    limitation: 'Historical captured public inputs before deliberate local reorg, not current canonical chain or production storage' });
  }
} else if (mode === 'run') {
  const poolBuild = JSON.parse(await readFile('vendor/tacit/pool-build.json', 'utf8'));
  const vendor = resolve('vendor/tacit/dapp/vendor/tacit-deps.min.js');
  const browserSource = `
import { ControlledSigner } from '${resolve('src/tacit/signer.ts').replaceAll('\\', '/')}';
import { PublicReleaseLedger } from '${resolve('src/tacit/release-ledger.ts').replaceAll('\\', '/')}';
import { SessionStorageAuthority } from '${resolve('src/tacit/journal.ts').replaceAll('\\', '/')}';
import { SingleBroadcast } from '${resolve('src/tacit/broadcast.ts').replaceAll('\\', '/')}';
import { keccak_256, secp } from '${vendor.replaceAll('\\', '/')}';
const hex = b => '0x' + Array.from(b, n => n.toString(16).padStart(2,'0')).join('');
const bytes = h => Uint8Array.from(h.slice(2).match(/../g) ?? [], n => parseInt(n,16));
const integer = n => { n=BigInt(n); if(n===0n)return new Uint8Array(); let s=n.toString(16); return bytes('0x'+(s.length%2?'0':'')+s); };
const concat = ps => {const b=new Uint8Array(ps.reduce((s,p)=>s+p.length,0)); let o=0; for(const p of ps){b.set(p,o);o+=p.length;}return b;};
const rlp = v => {const l=Array.isArray(v), b=l?concat(v.map(rlp)):v, base=l?192:128;return !l&&b.length===1&&b[0]<128?b:b.length<=55?concat([Uint8Array.of(base+b.length),b]):concat([Uint8Array.of(base+55+integer(b.length).length),integer(b.length),b]);};
function decode(raw) {const b=bytes(raw); function item(o){const p=b[o];if(p<128)return[b.slice(o,o+1),o+1];const list=p>=192,base=list?192:128;let n=p-base,start=o+1;if(n>55){const z=n-55;n=Number(BigInt(hex(b.slice(start,start+z))));start+=z;}const end=start+n;if(!list)return[b.slice(start,end),end];const values=[];while(start<end){const [v,next]=item(start);values.push(v);start=next;}return[values,end];}const [v,end]=item(0);if(end!==b.length||!Array.isArray(v)||v.length!==9)throw Error('RLP');return v;}
const num = b => b.length?BigInt(hex(b)):0n;
let id=0; async function rpc(method,params=[]){const response=await fetch('http://127.0.0.1:18546',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}),signal:AbortSignal.timeout(15000)});const v=await response.json();if(v.error)throw Error('LOCAL_RPC_ERROR');return v.result;}
const key=crypto.getRandomValues(new Uint8Array(32)); const otherKey=crypto.getRandomValues(new Uint8Array(32));
const address = k => hex(keccak_256(secp.getPublicKey(k,false).slice(1)).slice(12)); const sender=address(key), funded=address(otherKey);
const authority=new SessionStorageAuthority();let lease=authority.acquire();let ledger;let caps;let scope;const controllers=new Map();let signs=0,sends=0;
async function inspectSigned(raw){const f=decode(raw),v=num(f[6]),chain=(v-35n)/2n,recovery=Number((v-35n)%2n);const digest=keccak_256(rlp([...f.slice(0,6),integer(chain),new Uint8Array(),new Uint8Array()]));const publicKey=new secp.Signature(num(f[7]),num(f[8]),recovery).recoverPublicKey(digest).toRawBytes(false);return {hash:hex(keccak_256(bytes(raw))),transaction:{chainId:chain.toString(),sender:hex(keccak_256(publicKey.slice(1)).slice(12)),to:f[3].length?hex(f[3]):null,nonce:num(f[0]).toString(),value:num(f[4]).toString(),gasLimit:num(f[2]).toString(),pricing:{type:'legacy',gasPrice:num(f[1]).toString()},data:hex(f[5])}};}
async function sign(tx){signs++;const f=[integer(tx.nonce),integer(tx.pricing.gasPrice),integer(tx.gasLimit),tx.to===null?new Uint8Array():bytes(tx.to),integer(tx.value),bytes(tx.data)];const signature=await secp.signAsync(keccak_256(rlp([...f,integer(tx.chainId),new Uint8Array(),new Uint8Array()])),key,{lowS:true});return hex(rlp([...f,integer(BigInt(tx.chainId)*2n+35n+BigInt(signature.recovery)),integer(signature.r),integer(signature.s)]));}
function signer(allowed){return new ControlledSigner({readBalance:async a=>BigInt(await rpc('eth_getBalance',[a,'latest'])),sign,inspectSigned},{...caps,chainId:'1337',sender,allowedRecipients:allowed,allowDeployment:true},ledger);}
function controller(op,restored){return new SingleBroadcast({hashSigned:raw=>hex(keccak_256(bytes(raw))),persist:async state=>await ledger.persist(op,state),assertCanSend:()=>ledger.snapshot(),sendRaw:async raw=>{sends++;return await rpc('eth_sendRawTransaction',[raw]);},readReceipt:async h=>await rpc('eth_getTransactionReceipt',[h]),readBlockHash:async n=>(await rpc('eth_getBlockByNumber',[n,false]))?.hash,validateReceipt:r=>ledger.validateReceipt(op,r)},restored);}
async function run(op,kind,to,data,value='0',allowed=[]){const tx={chainId:'1337',sender,to,nonce:BigInt(await rpc('eth_getTransactionCount',[sender,'pending'])).toString(),value,gasLimit:'10000000',pricing:{type:'legacy',gasPrice:'2000000000'},data};const prepared=await signer(allowed).prepare(op,kind,tx);const c=controller(op);controllers.set(op,c);await c.broadcast(prepared.raw,prepared.reservationWei);const state=await c.reconcile();return state;}
globalThis.releaseC={rpc,run,init:async()=>{if(await rpc('eth_chainId')!=='0x539')throw Error('CHAIN');await rpc('anvil_setBalance',[sender,'0x3635c9adc5dea00000']);caps={maxGas:10000000n,maxGasPrice:2000000000n,maxValue:1000000n,maxFee:20000000000000000n,totalFee:200000000000000000n,totalValue:2000000n,maxTransactions:10};scope={chainId:'1337',pool:'0x0000000000000000000000000000000000000000',release:'controlled-c'};ledger=new PublicReleaseLedger(localStorage,scope,caps,lease.guard);return {sender,funded,scope,caps:Object.fromEntries(Object.entries(caps).map(([k,v])=>[k,typeof v==='bigint'?v.toString():v]))};},
snapshot:()=>({entries:ledger.snapshot(),totals:Object.fromEntries(Object.entries(ledger.totals()).map(([k,v])=>[k,v.toString()])),signs,sends}),
storageChecks:()=>{let competing=false;try{authority.acquire();}catch{competing=true;}const old=lease;old.release();let stale=false;try{ledger.snapshot();}catch{stale=true;}lease=authority.acquire();ledger=new PublicReleaseLedger(localStorage,scope,caps,lease.guard);const e=ledger.snapshot();for(const entry of e)controllers.set(entry.operation,controller(entry.operation,entry.state));return {competing,stale,reconstructed:e.length};},
reconcile:async op=>await controllers.get(op).reconcile(), retry:async op=>{try{await controllers.get(op).broadcast('0x12',1n);return false;}catch{return true;}},
negativeCaps:async to=>{const count=signs;let rejected=0;for(const changes of [{chainId:'97'},{gasLimit:'10000001'},{value:'1000001'},{to:sender}]){try{await signer([to]).prepare('cap-'+rejected,'positive',{chainId:'1337',sender,to,nonce:'9',value:'0',gasLimit:'21000',pricing:{type:'legacy',gasPrice:'2000000000'},data:'0x',...changes});}catch{rejected++;}}return {rejected,noSigning:count===signs};},
conservation:values=>{ledger.assertConservation(values.map(v=>({address:v.address,beforeWei:BigInt(v.beforeWei),afterWei:BigInt(v.afterWei)})));return true;}};
`;
  const bundled = await build({ stdin: { contents: browserSource, resolveDir: resolve('.'), sourcefile: 'tacit-release-c-browser.mjs' }, bundle: true, format: 'esm', platform: 'browser', write: false });
  const bundleBytes = bundled.outputFiles[0].contents;
  await save('runtime-inputs.json', { checkedAt: new Date().toISOString(), before, inputs: await hashes(['vendor/tacit/pool-build.json', relative(resolve('.'), vendor)]), bundleSha256: createHash('sha256').update(bundleBytes).digest('hex'), bundleBytes: bundleBytes.length,
    method: 'Browser-only synthetic legacy EIP155 signing and recovered signed sender; direct loopback raw bytes never enter Node', ports: [18546,18547] });
  const server = createServer((req, res) => { res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src http://127.0.0.1:18546; base-uri 'none'; object-src 'none'"); res.setHeader('Cache-Control','no-store'); if(req.url==='/core.mjs'){res.setHeader('Content-Type','text/javascript');res.end(bundleBytes);}else if(req.url==='/'){res.setHeader('Content-Type','text/html');res.end('<script type="module" src="/core.mjs"></script>');}else{res.statusCode=404;res.end();} });
  let context; let profile; let failure; let stage='startup'; const operations=[]; const checks=[];
  await promisify(server.listen.bind(server))(18547,'127.0.0.1');
  try {
    profile=await mkdtemp(resolve(tmpdir(),'tacit-release-c-'));await save('profile.json',{path:profile});
    context=await chromium.launchPersistentContext(profile,{channel:'msedge',headless:true});const page=await context.newPage();await page.goto('http://127.0.0.1:18547');await page.waitForFunction(()=>!!globalThis.releaseC);
    const config=await page.evaluate(()=>globalThis.releaseC.init());
    const rpc=async(method,params=[])=>await page.evaluate(async({method,params})=>await globalThis.releaseC.rpc(method,params),{method,params});
    const beforeBalance={};for(const a of [config.sender,config.funded])beforeBalance[a]=BigInt(await rpc('eth_getBalance',[a,'latest'])).toString();
    const word=v=>BigInt(v).toString(16).padStart(64,'0');
    async function operation(operation,kind,to,data,value='0',allowed=[]){stage=operation;const state=await page.evaluate(async v=>await globalThis.releaseC.run(...v),[operation,kind,to,data,value,allowed]);const transaction=await rpc('eth_getTransactionByHash',[state.hash]);const receipt=await rpc('eth_getTransactionReceipt',[state.hash]);const canonicalBlockHash=(await rpc('eth_getBlockByNumber',[receipt.blockNumber,false])).hash;assert.ok(transaction,'Capture actual transaction before any reorg');assert.equal(canonicalBlockHash,receipt.blockHash);
      const publicTx=Object.fromEntries(['hash','chainId','from','to','nonce','value','gas','gasPrice','type','blockHash','blockNumber','transactionIndex'].map(k=>[k,transaction[k]]));
      operations.push({operation,kind,transaction:publicTx,receipt,canonicalBlockHash});await save('operation-'+operation+'.json',operations.at(-1));return receipt;}
    const verifier=await operation('deploy-verifier','deployment',null,'0x'+poolBuild.contracts['src/TransactVerifier.sol'].TransactVerifier.evm.bytecode.object);assert.equal(verifier.status,'0x1');
    const pool=await operation('deploy-pool','deployment',null,'0x'+poolBuild.contracts['src/TacitEvmPool.sol'].TacitEvmPool.evm.bytecode.object+word(verifier.contractAddress)+word(0));assert.equal(pool.status,'0x1');
    const funding=await operation('fund-independent','funding',config.funded,'0x','1000',[config.funded]);assert.equal(funding.status,'0x1');
    const snapshot=await rpc('evm_snapshot');
    const positive=await operation('positive-transfer','positive',config.funded,'0x','700',[config.funded]);assert.equal(positive.status,'0x1');
    const negative=await operation('negative-pool','negative',pool.contractAddress,'0xdeadbeef','25',[pool.contractAddress]);assert.equal(negative.status,'0x0');
    checks.push('actual-browser-controlled-verifier-and-pool-deployment','actual-controlled-independent-funding','actual-positive-transfer','actual-negative-pool-revert-gas-counted-value-not-sent');
    const balances=[];for(const a of [config.sender,config.funded,pool.contractAddress])balances.push({address:a,beforeWei:beforeBalance[a]??'0',afterWei:BigInt(await rpc('eth_getBalance',[a,'latest'])).toString()});
    assert.equal(await page.evaluate(v=>globalThis.releaseC.conservation(v),balances),true);
    assert.deepEqual(await page.evaluate(v=>globalThis.releaseC.negativeCaps(v),config.funded),{rejected:4,noSigning:true});
    const ownership=await page.evaluate(()=>globalThis.releaseC.storageChecks());assert.deepEqual(ownership,{competing:true,stale:true,reconstructed:5});
    assert.equal(await page.evaluate(()=>globalThis.releaseC.retry('positive-transfer')),true);
    const preReorg=await page.evaluate(()=>globalThis.releaseC.snapshot());assert.equal(preReorg.sends,5);assert.equal(preReorg.signs,5);
    await save('public-inputs.json',{schema:1,method:'offline-public-receipt-replay',...config,operations,balances,preReorg,checks,ownership,capturedBeforeDeliberateReorg:true});
    assert.equal(await rpc('evm_revert',[snapshot]),true);
    assert.equal(await rpc('eth_getTransactionByHash',[positive.transactionHash]),null);
    let reorg=false;try{await page.evaluate(()=>globalThis.releaseC.reconcile('positive-transfer'));}catch(error){reorg=/RECEIPT_REORG/.test(error.message);}assert.equal(reorg,true);
    assert.equal(await page.evaluate(()=>globalThis.releaseC.retry('positive-transfer')),true);
    const postReorg=await page.evaluate(()=>globalThis.releaseC.snapshot());assert.equal(postReorg.sends,5);assert.equal(postReorg.entries.find(e=>e.operation==='positive-transfer').state.status,'unknown');
    await save('reorg.json',{checkedAt:new Date().toISOString(),actualPositiveTransactionDisappeared:true,canonicalReplacementInvented:false,postReorg,scope:'Only positive operation reconciled after actual local reorg; negative also removed and historical pre-reorg receipt is not current canonical'});
    checks.push('complete-actual-balance-conservation','four-cap-controls-before-signing','competing-owner-denied-and-stale-lease-revoked','same-session-public-ledger-reconstruction','actual-reorg-reservation-restored-no-resend');stage='complete';
  } catch(error) { failure=error instanceof Error?error.message:'LOCAL_FAILURE';process.exitCode=1; }
  finally {if(context)await context.close();await promisify(server.close.bind(server))();if(profile)await rm(profile,{recursive:true,force:true});await save('runtime-result.json',{checkedAt:new Date().toISOString(),stage,failure,checks,operations:operations.length,browserHttpProfileCleanup:true,before,after:await hashes(owned),limitations:['Synthetic local1337 only; no Tacit97/Nym/gas spending','Controlled release positive is EOA native transfer; private payment/proofs/full protected lifecycle remain D scope','Session authority is trusted single runtime memory; no process crash/power-loss/hostile JS/storage support','Production signing remains blocked pending accepted independent authority','No raw signed bytes, keys, witness or calldata persisted; direct browser-Anvil transport is test only']});}
} else throw new Error('Usage: node --experimental-strip-types scripts/tacit-release-local.mjs run|replay|cleanup');
console.log(JSON.stringify({mode,exit:process.exitCode??0}));
