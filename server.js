import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, readdirSync } from 'node:fs'
import { statfs, rm, unlink, lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve, join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import { Storage } from './storage.js'
import { Exports } from './exports.js'
import { Vocaster } from './native.js'
import { createHostAuth } from './host-auth.js'
import { createLobby } from './lobby.js'

process.umask(0o077)
const { PORT='4197', STUDIO_KEY, PUBLIC_ORIGIN, TURN_SECRET, TURN_URLS } = process.env
const local = !PUBLIC_ORIGIN
const auth = createHostAuth({key:STUDIO_KEY,passwordHash:process.env.STUDIO_PASSWORD_HASH})
const lobby = createLobby()
const origin = PUBLIC_ORIGIN || 'http://127.0.0.1:'+PORT
if (!local && (new URL(origin).protocol!=='https:' || new URL(origin).origin!==origin ||
               !STUDIO_KEY || STUDIO_KEY.length<32)) {
  throw Error('Set PUBLIC_ORIGIN to an HTTPS origin without a trailing slash and STUDIO_KEY to a long random secret.')
}
const data = resolve(process.env.STUDIO_DATA || join(homedir(),'Movies','GAH Studio'))
const roomsPath = join(data,'rooms')
mkdirSync(roomsPath,{recursive:true})
const secretFile=join(data,'room.key')
if (!existsSync(secretFile)) writeFileSync(secretFile,randomBytes(32),{flag:'wx'})
const key=readFileSync(secretFile)
const media = new Storage(data)
const exports = new Exports(data,media)
const native = new Vocaster(data,local && process.env.DISABLE_VOCASTER!=='1')
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const rooms=new Map()
const channels=new Map()
const deleting=new Set()
const transfers=new Map()
// Phone tests have their own loopback listener. Its scope is assigned by
// this process, never by a Host header or a client-supplied forwarding header.
const phones=new Map()
const token=(room,role)=>createHmac('sha256',key).update(room+'|'+role).digest('base64url')
const digest=s=>createHash('sha256').update(String(s)).digest()
const eq=(a,b)=>typeof a==='string' && !!b && timingSafeEqual(digest(a),digest(b))
const save=r=>{
  const path=join(roomsPath,r.id+'.json')
  writeFileSync(path+'.new', JSON.stringify(r),{flush:true})
  renameSync(path+'.new',path)
  rooms.set(r.id,r)
}
for (const file of readdirSync(roomsPath).filter(f=>f.endsWith('.json'))) {
  const r=JSON.parse(readFileSync(join(roomsPath,file),'utf8'))
  rooms.set(r.id,r)
}
const relay=!!(TURN_SECRET && TURN_URLS)
function iceServers(room) {
  const servers=local && !phones.get(room)?.origin ? [] : [{urls:process.env.STUN_URL || 'stun:stun.cloudflare.com:3478'}]
  if (relay) {
    const username=Math.ceil(Date.now()/1000+43200)+':'+randomUUID()
    servers.push({urls:TURN_URLS.split(','),username,credential:createHmac('sha1',TURN_SECRET).update(username).digest('base64')})
  }
  return servers
}
function roleOf(room,t) {
  return ['host','guest'].find(role=>eq(t,token(room,role)))
}
function fail(status,message) {throw Object.assign(Error(message),{status})}
const json=(res,x,status=200)=>{
  res.writeHead(status,{'Content-Type':'application/json'})
  res.end(JSON.stringify(x))
}
async function raw(req,max) {
  if (+req.headers['content-length']>max) fail(413,'Request too large.')
  const chunks=[]
  let total=0
  for await (const chunk of req) {
    total+=chunk.length
    if (total>max) fail(413,'Request too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
async function readJson(req) {
  const data=await raw(req,16384)
  try {
    const obj=JSON.parse(data)
    if (obj && typeof obj==='object') return obj
  } catch {}
  fail(400,'Invalid request body.')
}
const mime={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2','.svg':'image/svg+xml','.webp':'image/webp'}
const publicDir=fileURLToPath(new URL('public/',import.meta.url))
const assets=new Map()
const notices=new Set(['icons/LICENSE','fonts/Source-Sans-3-OFL.txt'])
for(const path of readdirSync(publicDir,{recursive:true})) {
  if(mime[extname(path)]||notices.has(path)) assets.set('/'+path,readFileSync(join(publicDir,path)))
}
// Keep the initial phone load small when each request crosses a shared test link.
const css=assets.get('/studio.css').toString().replace(/url\((\/icons\/[\w-]+\.svg)\)/g,
  (url,path)=>assets.has(path)?'url(data:image/svg+xml;base64,'+assets.get(path).toString('base64')+')':url)
assets.set('/studio.css',Buffer.from(css))
const compressed=new Map([...assets].filter(([path])=>/\.(?:css|svg|html|js)$/.test(path))
  .map(([path,bytes])=>[path,gzipSync(bytes)]))
async function prepareGuestPage() {
  if(assets.has('/phone-app.js')) return
  const {build}=await import('esbuild')
  const bundle=await build({entryPoints:[join(publicDir,'app.js')],bundle:true,format:'esm',
    minify:true,target:['safari18','chrome120'],write:false})
  const html=assets.get('/index.html').toString().replace('src="/app.js"', 'src="/phone-app.js"')
    .replace('href="/studio.css"', 'href="/phone-studio.css"')
    .replace('<link rel="stylesheet" href="/phone.css">','')
    .replace('<img src="/GAH-Revenue.webp"', '<img loading="lazy" src="/GAH-Revenue.webp"')
  for(const [path,bytes] of [
    ['/phone-app.js',bundle.outputFiles[0].contents],
    ['/phone-index.html',Buffer.from(html)],
    ['/phone-studio.css',Buffer.concat([assets.get('/studio.css'),assets.get('/phone.css')])],
  ]) {
    assets.set(path,bytes)
    compressed.set(path,gzipSync(bytes))
  }
}
function okOrigin(req,expected) {
  return !!expected && req.headers.host===new URL(expected).host &&
    (!req.headers.origin || req.headers.origin===expected)
}
function hostView(r) {
  return {...r,hostToken:token(r.id,'host'),guestToken:r.mode==='remote'&&!r.closed?token(r.id,'guest'):null}
}
function validCookie(req,id) {
  const c=req.headers.cookie?.split(/; */).find(item=>item.startsWith('download='))
  const [expires,sign]=(c||'').slice(9).split('.')
  return +expires>Date.now() && eq(sign,token(id,'download'+expires))
}
function blockedProject(r) {
  const c=channels.get(r.id)
  if(r.activeTake||c?.active||c?.starting||native.session?.room===r.id) return 'Finish the recording first.'
  if(c && Object.keys(c.clients).length) return 'Leave or end the session before deleting.'
  if(phones.has(r.id)) return 'Stop the phone link first.'
  if(exports.busy(r.id)) return 'Wait for exports to finish.'
  if(transfers.has(r.id)) return 'Wait for file transfers to finish.'
}
async function projectInfo(r) {
  const tracks=(await media.list(r.id)).filter(t=>!t.archived).sort((a,b)=>a.id.localeCompare(b.id))
  const wav=(await Promise.all(r.takes.filter(t=>t.isolated).map(t=>native.files(r.id,t.id)))).flat()
  const files=await exports.files(r.id)
  const bytes=[...tracks,...files].reduce((n,t)=>n+t.bytes,0)+wav.reduce((n,f)=>n+f.size,0)
  const reason=blockedProject(r)
  const revision=digest(JSON.stringify([r,tracks,wav,files])).toString('hex')
  return {bytes,takes:r.takes.length,tracks:tracks.length,wav:wav.length,exports:files.length,
    incomplete:tracks.filter(t=>!t.complete).length,canDelete:!reason,reason,revision}
}

async function deleteProject(r,revision) {
  const id=r.id
  if(!uuid.test(id)||rooms.get(id)!==r) fail(404,'Room not found.')
  const reason=blockedProject(r)
  if(reason || deleting.has(id)) fail(409,reason||'This project is being removed.')
  // Reserve this one project before rechecking the confirmation snapshot.
  // An upload, invite, export or socket cannot race the filesystem changes.
  deleting.add(id)
  try {
    const current=await projectInfo(r)
    if(!current.canDelete||!eq(revision,current.revision)) fail(409,'Project changed. Refresh Recordings and review it again.')
    const dirs=[media.root,native.dir,exports.dir]
    for(const dir of dirs) {
      const info=await lstat(dir).catch(e=>{if(e.code!=='ENOENT')throw e})
      if(info&&!info.isDirectory()) fail(409,'Unexpected project storage path.')
    }
    // Only the three application-managed subdirectories for this UUID.
    // User downloads and other projects are deliberately outside this set.
    for(const dir of dirs) await rm(join(dir,id),{recursive:true,force:true})
    await unlink(join(roomsPath,id+'.json'))
    clearTimeout(channels.get(id)?.expire)
    channels.delete(id)
    lobby.clearRoom(id)
    rooms.delete(id)
    return {ok:true}
  } finally {
    media.forget(id)
    deleting.delete(id)
  }
}

async function route(req,res,scope) {
  const [,api,collection,id,action,track,verb]=new URL(req.url,origin).pathname.split('/')
  if(api!=='api'||collection!=='rooms'||!rooms.has(id)) return handleRequest(req,res,scope)
  if(deleting.has(id)) fail(409,'This project is being removed.')
  // Listing a take and checking its export options can happen together. Only
  // writes and file transfers should disable deletion during that refresh.
  const reading=req.method==='GET'||req.method==='HEAD'
  const file=track&&verb&&['wav','tracks','exports'].includes(action)
  if(action==='project'||reading&&!file) return handleRequest(req,res,scope)
  transfers.set(id,(transfers.get(id)||0)+1)
  try { return await handleRequest(req,res,scope) }
  finally {
    const n=transfers.get(id)-1
    if(n) transfers.set(id,n)
    else transfers.delete(id)
  }
}

async function handleRequest(req,res,scope) {
  if (!okOrigin(req,scope?scope.origin:origin)) fail(403,'Check the studio address.')
  const path=new URL(req.url,origin).pathname
  const get=req.method==='GET'
  const post=req.method==='POST'
  const asset=path==='/'?(scope?'/phone-index.html':'/index.html'):path==='/recover'&&!scope?'/index.html':path
  if(get && assets.has(asset)) {
    const gzip=compressed.has(asset) && /(?:^|,\s*)gzip(?:,|$)/.test(req.headers['accept-encoding']||'')
    if(gzip) res.setHeader('Content-Encoding','gzip')
    res.writeHead(200,{'Content-Type':mime[extname(asset)]||'text/plain; charset=utf-8',Vary:'Accept-Encoding'})
    return res.end((gzip?compressed:assets).get(asset))
  }
  if(get && path==='/api/config') {
    if(scope) return json(res,{local:false,relay,guestOnly:true,studio:'GAH'})
    const disk=local ? await statfs(data).catch(()=>null) : null
    return json(res,{local,relay,studio:'GAH',diskFree:disk?disk.bavail*disk.bsize:undefined})
  }
  const bearer=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
  if(scope && (!path.startsWith('/api/rooms/'+scope.id+'/') && path!=='/api/rooms/'+scope.id ||
      !eq(bearer,token(scope.id,'guest')))) fail(403,'Private guest link required.')
  if(!local && !scope && (path==='/api/login'||path.startsWith('/api/lobby/'))) {
    if(req.headers['x-studio']!=='1') fail(403,'Open the studio first.')
    // Caddy replaces untrusted forwarded headers. The app port is private.
    const ip=req.headers['x-forwarded-for']?.split(',').at(-1).trim()||req.socket.remoteAddress
    if(post&&path==='/api/login') {
      const {password}=await readJson(req)
      return json(res,{token:await auth.login(password,ip)})
    }
    if(post&&path==='/api/lobby/request') return json(res,lobby.request((await readJson(req)).name,ip))
    if(post&&path==='/api/lobby/poll') return json(res,lobby.poll((await readJson(req)).ticket))
    if(post&&path==='/api/lobby/cancel') {
      lobby.cancel((await readJson(req)).ticket)
      return json(res,{ok:true})
    }
    if(!auth.valid(bearer)) fail(401,'Sign in as the host.')
    if(get&&path==='/api/lobby/waiting') return json(res,lobby.list())
    if(post&&path==='/api/lobby/decision') {
      const {id,admit,room}=await readJson(req)
      if(admit) {
        const r=rooms.get(room), c=channels.get(room)
        if(!r||deleting.has(room)||r.closed||r.mode!=='remote') fail(409,'Open a remote room first.')
        if(c?.clients.guest||r.activeTake||c?.active||c?.starting) fail(409,'This room is busy.')
      }
      lobby.decide(id,admit,room,admit?token(room,'guest'):null)
      return json(res,{ok:true})
    }
    fail(404,'Unknown route.')
  }
  if (path==='/api/rooms'||path==='/api/storage') {
    // Loopback only. A custom header and strict Host/Origin checks prevent cross-site requests.
    if (req.headers['x-studio']!=='1' || (!local && !auth.valid(bearer))) fail(401,'Sign in as the host.')
    if(path==='/api/storage') {
      if(!get) fail(405,'Use GET for storage information.')
      return json(res,await media.space())
    }
    if (get) return json(res,[...rooms.values()].sort((a,b)=>b.created-a.created).map(hostView))
    if (post) {
      const {mode,title}=await readJson(req)
      if(!['remote','inperson'].includes(mode)) fail(400,'Choose a recording mode.')
      const r={id:randomUUID(),title:String(title||'Untitled session').trim().slice(0,96),mode,created:Date.now(),takes:[]}
      save(r)
      return json(res,hostView(r),201)
    }
  }
  const [,api,collection,id,action,track,verb,index,extra]=path.split('/')
  const r=rooms.get(id)
  if (api!=='api'||collection!=='rooms'||!r||extra!==undefined) fail(404,'Room not found.')
  const role=roleOf(id,bearer)
  const download=get||req.method==='HEAD'
  if(scope) scope.lastActivity=Date.now()
  if(!scope && download && validCookie(req,id) && uuid.test(track)) {
    if(action==='tracks' && verb==='download') return media.serve(id,track,req,res)
    if(action==='wav' && ['guest','host'].includes(verb)) return native.serve(id,track,verb,res)
    if(action==='exports' && verb && index===undefined && !bearer) return exports.serve(r,track,verb,req,res)
  }
  if (!role || role==='guest' && r.mode!=='remote') fail(403,'Invalid studio link.')
  if(get && !action) {
    if (role==='guest' && r.closed) fail(410,'This session has ended. Pending uploads will still resume.')
    return json(res,role==='host'?hostView(r):{id,title:r.title,mode:r.mode,activeTake:r.activeTake})
  }
  // The temporary site only needs guest UI, room metadata and signalling.
  // The phone transfers its originals over the WebRTC data channel.
  if(scope) fail(403,'Guest page only.')
  if(action==='tracks' && uuid.test(track) && (verb==='parts'||verb==='finish')) {
    if(req.method==='PUT' && verb==='parts') {
      const take=req.headers['x-take']
      if(!r.takes.some(t=>t.id===take)) fail(400,'Unknown take.')
      const body=await raw(req,4*1024*1024)
      await media.put({room:id,id:track,index,role,take,hash:req.headers['x-sha256'],body,
        expectedBytes:Number(req.headers['x-track-bytes'])})
      return json(res,{ok:true})
    }
    if(post && verb==='finish') {
      const {take,name,startedAt,mime,bytes,parts,interrupted}=await readJson(req)
      if(!r.takes.some(t=>t.id===take)) fail(400,'Unknown take.')
      await media.finish({room:id,id:track,role,take,name,startedAt,mime,bytes,parts,interrupted})
      broadcast(id,{type:'uploaded',role,take})
      return json(res,{ok:true})
    }
  }
  if(role!=='host') fail(403,'Host only.')
  if(action==='project' && verb===undefined) {
    if(get&&!track) return json(res,await projectInfo(r))
    if(post&&track==='delete') {
      const {revision}=await readJson(req)
      return json(res,await deleteProject(r,revision))
    }
  }
  if(action==='exports' && uuid.test(track)) {
    if(get && !verb && index===undefined) return json(res,await exports.list(r,track))
    if(post && verb && index==='remove') return json(res,await exports.clear(r,track,verb))
    if(post && verb && index===undefined) {
      if(r.activeTake===track||channels.get(id)?.active?.id===track) fail(409,'Finish recording first.')
      const state=await exports.prepare(r,track,verb)
      return json(res,state,state.status==='ready'?200:202)
    }
  }
  if(post && action==='title') {
    const {title}=await readJson(req)
    if(r.closed||typeof title!=='string'||!title.trim()||title.length>96) fail(400,'Enter a session title of up to 96 characters.')
    r.title=title.trim()
    save(r)
    broadcast(id,{type:'title',title:r.title})
    return json(res,{title:r.title})
  }
  if(get && action==='capacity') return json(res,await media.capacity(id))
  if(local && action==='phone' && r.mode==='remote') {
    if(get) return json(res,await phoneDetails(id))
    if(!post || req.headers.origin!==origin) fail(403,'Open the local studio first.')
    if(r.activeTake || channels.get(id)?.active||channels.get(id)?.starting) fail(409,'Stop the take first.')
    if(track==='stop') {
      await stopPhone(id)
      return json(res,{origin:null})
    }
    if(r.closed) fail(410,'This session ended.')
    if(!phones.has(id)) await startPhone(r)
    if(!phones.get(id)?.ready) fail(409,'The phone link is still starting.')
    return json(res,await phoneDetails(id))
  }
  if(get && action==='tracks') {
    const tracks=await media.list(id,{progress:true})
    const wav=(await Promise.all(r.takes.filter(t=>t.isolated).map(t=>native.files(id,t.id)))).flat()
    return json(res,{tracks,wav,takes:r.takes})
  }
  if(post && action==='download') {
    const expires=Date.now()+3600000
    res.setHeader('Set-Cookie','download='+expires+'.'+token(id,'download'+expires)+'; Path=/api/rooms/'+id+'/; HttpOnly; SameSite=Strict; Max-Age=3600'+(local?'':'; Secure'))
    return json(res,{ok:true})
  }
  if(get && action==='native') return json(res,await native.info())
  if(post && action==='close') {
    if(r.activeTake || channels.get(id)?.active || channels.get(id)?.starting) fail(409,'Stop the take first.')
    r.closed=true
    save(r)
    lobby.clearRoom(id)
    broadcast(id,{type:'closed'})
    if(phones.has(id)) await stopPhone(id)
    for(const ws of Object.values(channels.get(id)?.clients||{})) ws.close(4003,'Room closed')
    return json(res,{ok:true})
  }
  fail(404,'Unknown route.')
}

function studioServer(scope=null) {
 const http=createServer((req,res)=>{
  const address=scope?scope.origin:origin
  if(!address) {res.writeHead(403);res.end();return}
  if(scope) res.setHeader('Strict-Transport-Security','max-age=3600')
  res.setHeader('Cache-Control','no-store')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Permissions-Policy','camera=(self), microphone=(self), geolocation=()')
  res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; connect-src 'self' blob: "+address.replace(/^http/,'ws')+"; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'")
  route(req,res,scope).catch(err=>{
    if(res.headersSent) return res.destroy()
    if(!err.status) console.error(err.message)
    json(res,{error:err.status?err.message:'Could not save your request. Check server storage.',missing:err.missing},err.status||500)
  })
 })
 http.on('upgrade',(req,socket,head)=>{
   const address=scope?scope.origin:origin
   if(!okOrigin(req,address)||req.headers.origin!==address||req.url!=='/signal') return socket.destroy()
   wss.handleUpgrade(req,socket,head,ws=>{
     ws.scope=scope
     wss.emit('connection',ws)
   })
 })
 return http
}
const wss=new WebSocketServer({noServer:true,maxPayload:128*1024})
const server=studioServer()
async function phoneDetails(id) {
  const instance=phones.get(id)
  if(!instance?.ready) return {origin:null}
  const link=instance.origin+'/#'+new URLSearchParams({room:id,guest:token(id,'guest')})
  const qr=await import('qrcode')
  return {origin:instance.origin,qr:await qr.default.toDataURL(link,{width:440,margin:4})}
}
async function stopPhone(id) {
  const instance=phones.get(id)
  if(!instance)return
  phones.delete(id)
  instance.ready=false
  instance.origin=null
  clearInterval(instance.idle)
  send(channels.get(id)?.clients.host,{type:'ice',ice:iceServers(id)})
  for(const ws of wss.clients) if(ws.scope===instance) ws.terminate()
  instance.server.close()
  instance.server.closeAllConnections()
  await instance.tunnel?.close()
}
async function startPhone(r) {
  const id=r.id
  const instance={id,origin:null}
  phones.set(id,instance)
  const http=instance.server=studioServer(instance)
  try {
    await new Promise((resolve,reject)=>{
      http.once('error',reject)
      http.listen(0,'127.0.0.1',resolve)
    })
    await prepareGuestPage()
    const {startTunnel}=await import('./phone.js')
    const tunnel=await startTunnel(http.address().port,()=>{
      if(phones.get(id)===instance) {
        void stopPhone(id)
        send(channels.get(id)?.clients.host,{type:'phoneClosed'})
      }
    })
    if(phones.get(id)!==instance||r.closed) {
      await tunnel.close()
      fail(410,'Link closed.')
    }
    instance.tunnel=tunnel
    instance.origin=tunnel.origin
    // Registration alone does not guarantee that the URL resolves. Test the
    // actual guest endpoint before handing out a QR. No credentials sent.
    for(let i=0;i<4 && phones.get(id)===instance;i++) {
      if(i) await wait(1250)
      try {
        const response=await fetch(tunnel.origin+'/api/config',{redirect:'error',signal:AbortSignal.timeout(5000)})
        if(response.ok && (await response.json()).guestOnly===true) {
          instance.ready=true
          break
        }
      } catch {}
    }
    if(!instance.ready||phones.get(id)!==instance) throw Error('Guest endpoint offline.')
    instance.lastActivity=Date.now()
    instance.idle=setInterval(()=>{
      const clients=channels.get(id)?.clients
      if(clients?.host||clients?.guest) instance.lastActivity=Date.now()
      else if(Date.now()-instance.lastActivity>30*60*1000) void stopPhone(id)
    },60000).unref()
    send(channels.get(id)?.clients.host,{type:'ice',ice:iceServers(id)})
  } catch(e) {
    if(phones.get(id)===instance) await stopPhone(id)
    console.error('Phone link:',e.message)
    fail(503,'Could not start the temporary phone link. Check your connection and try again. Some networks block SSH.')
  }
}
function send(ws,msg) {
  if (ws?.readyState===WebSocket.OPEN) ws.send(JSON.stringify(msg))
}
function broadcast(id,msg) {
  for(const ws of Object.values(channels.get(id)?.clients||{})) send(ws,msg)
}
function stop(id,reason) {
  const c=channels.get(id)
  if (!c?.active) return
  const take=c.active.id
  c.active.end=Date.now()
  c.active=null
  native.stop(id)
  const r=rooms.get(id)
  if(r.activeTake===take || r.mode==='inperson') {
    delete r.activeTake
    // Always deliver a host stop, even if a disk error prevents saving it.
    try { save(r) } catch (e) {
      console.error('Saving take stop:',e.message)
      broadcast(id,{type:'warning',message:'Could not save the stop on the server. Keep local copies and check server storage.'})
    }
  }
  broadcast(id,{type:'stop',take,reason})
}
function setPaused(r,c,msg) {
  const take=c.active
  if(!take || take.id!==msg.take || typeof msg.paused!=='boolean' || Date.now()<take.start) return
  const reply=()=>broadcast(r.id,{type:'pause',take:take.id,pausedAt:take.pausedAt||0,pausedMs:take.pausedMs||0})
  if(!!take.pausedAt===msg.paused) return reply()
  if(take.isolated && !native.pause(r.id,take.id,msg.paused)) {
    return send(c.clients.host,{type:'error',message:'Vocaster could not change pause state. Finish this take and reopen the Mac studio.'})
  }
  const now=Date.now()
  if(msg.paused) take.pausedAt=now
  else {
    take.pausedMs=(take.pausedMs||0)+now-take.pausedAt
    delete take.pausedAt
  }
  try { save(r) } catch {
    broadcast(r.id,{type:'warning',message:'The server could not save the pause state. Check both recording indicators.'})
  }
  reply()
}
function presence(id) {
  const {clients,guestLeft}=channels.get(id)
  broadcast(id,{type:'presence',guestLeft,peers:Object.fromEntries(Object.entries(clients).map(([role,ws])=>
    [role,{name:ws.displayName,ready:ws.ready,recording:ws.recording,paused:ws.paused,stopped:ws.stopped,format:ws.format,session:ws.session}]))})
}
async function start(r,c,ws,request) {
  const error=message=>send(ws,{type:'error',message})
  const ready=()=>c.clients.host===ws && ws.ready && (r.mode==='inperson'||c.clients.guest?.ready)
  if(c.active || c.starting || r.closed || !ready()) return error('Both participants must be ready.')
  c.starting=true
  try {
    const take={id:randomUUID(),isolated:request.isolated===true && local && r.mode==='inperson'}
    if(take.isolated) {
      if(request.mixVersion!==1) return error('Reload the studio before recording with the Vocaster.')
      const mutes={hostMuted:request.hostMuted===true,guestMuted:request.guestMuted===true}
      // Keep native audio local and attached only to the same host tab, including reconnects.
      const owner=()=>{
        const host=c.clients.host
        return host?.instance===ws.instance && host?.readyState===WebSocket.OPEN ? host : null
      }
      const notify=msg=>{
        send(owner(),msg)
        if(msg.type==='nativeError'&&c.active===take) stop(r.id,'Vocaster stopped.')
      }
      const feed=buffer=>{
        const target=owner()
        if(target && target.bufferedAmount<48000) target.send(buffer,{binary:true})
      }
      take.wavStart=await native.start(r.id,take.id,notify,mutes,feed)
    }
    if(!ready()||r.closed) {native.stop(r.id); return error('Devices disconnected. Try again.')}
    take.start=Date.now()+2000
    r.takes.push(take)
    // Only remote recorders run independently of this process. Persist a
    // pointer before start so a reconnect cannot be mistaken for a host stop.
    if(r.mode==='remote') r.activeTake=take.id
    try { save(r) } catch (e) {
      r.takes.pop()
      delete r.activeTake
      throw e
    }
    c.active=take
    broadcast(r.id,{type:'start',take})
    setTimeout(()=>{
      if(c.active===take && (!c.clients.host?.recording ||
          (r.mode==='remote'&&!c.guestLeft&&!c.clients.guest?.stopped&&!c.clients.guest?.recording)))
        broadcast(r.id,{type:'warning',code:'missingRecording',message:'Missing recording confirmation. Check both recording indicators.'})
    },6500).unref()
  } catch(err) {
    native.stop(r.id)
    error(err.message)
  } finally { c.starting=false }
}
wss.on('connection',ws=>{
  let id,role,c,r,requests=0
  ws.alive=true
  ws.on('pong',()=>{ws.alive=true})
  ws.on('error',()=>ws.terminate())
  const limit=setTimeout(()=>ws.close(4001,'Invalid link'),7000)
  const rate=setInterval(()=>requests=0,10000)
  ws.on('message',raw=>{
    if (++requests>400) return ws.close(4008)
    let msg
    try {msg=JSON.parse(raw)} catch {return ws.close(4000)}
    if (!msg || typeof msg.type!=='string') return ws.close(4000)
    if (!id) {
      r=rooms.get(msg.room)
      role=r && roleOf(r.id,msg.token)
      if(ws.scope && (msg.room!==ws.scope.id || role!=='guest' || !ws.scope.origin)) return ws.close(4001,'Guest only')
      if(msg.type!=='join'||!role||deleting.has(r.id)||r.closed||(role==='guest'&&r.mode!=='remote')) return ws.close(4001,'Invalid link')
      clearTimeout(limit)
      c=channels.get(r.id) || {clients:{},active:r.activeTake ? r.takes.find(t=>t.id===r.activeTake) : null}
      const old=c.clients[role]
      if(old && (!uuid.test(msg.instance) || msg.instance!==old.instance)) return ws.close(4009,'Already joined')
      if(old) old.terminate()
      ws.instance=msg.instance
      ws.session=uuid.test(msg.session)?msg.session:null
      id=r.id
      channels.set(id,c)
      c.clients[role]=ws
      if(role==='guest') {c.guestLeft=false;lobby.clearRoom(id)}
      ws.displayName=String(msg.name||role).trim().slice(0,48)
      ws.recording=!!c.active && msg.recording===c.active.id
      ws.ready=false
      clearTimeout(c.expire)
      send(ws,{type:'welcome',ice:iceServers(id),active:c.active,now:Date.now()})
      presence(id)
      if(old && (!ws.session || old.session!==ws.session)) send(c.clients[role==='host'?'guest':'host'],{type:'peerReplaced'})
      return
    }
    if(c.clients[role]!==ws) return
    const other=c.clients[role==='host'?'guest':'host']
    switch(msg.type) {
      case 'clock': return send(ws,{type:'clock',at:msg.at,now:Date.now()})
      case 'signal': return send(other,{type:'signal',data:msg.data})
      case 'status':
        if(ws.stopped && c.active) return
        ws.session=uuid.test(msg.session)?msg.session:null
        if(msg.ready===true) ws.stopped=false
        ws.format=typeof msg.format==='string'?msg.format.slice(0,48):''
        ws.ready=msg.ready===true
        ws.recording=!!c.active && msg.recording===c.active.id
        ws.paused=ws.recording && msg.paused===true
        return presence(id)
      case 'start': if(role==='host') void start(r,c,ws,msg); break
      case 'pause': if(role==='host') setPaused(r,c,msg); break
      case 'mute':
        if (role==='host' && c.active?.isolated && c.active.id===msg.take &&
            !native.mute(id,msg.take,msg.speaker,msg.muted))
          send(ws,{type:'muteError',take:msg.take,message:'Could not change the mic. Check the Vocaster.'})
        break
      case 'stopGuest':
        // The guest can withdraw from capture but stay connected for uploads.
        if(role==='guest' && c.active && msg.take===c.active.id) {
          if(!c.active.guestLeftAt) {
            c.active.guestLeftAt=Date.now()
            try { save(r) } catch { send(other,{type:'warning',message:'Guest capture ended early.'}) }
          }
          ws.stopped=true
          ws.ready=ws.recording=false
          ws.format=''
          presence(id)
        }
        break
      case 'stop': if(role==='host' && c.active && msg.take===c.active.id) stop(id,'Host stopped the take.'); break
    }
  })
  ws.on('close',(code,reason)=>{
    clearTimeout(limit)
    clearInterval(rate)
    if (!id || c.clients[role]!==ws) return
    delete c.clients[role]
    if(role==='guest') c.guestLeft=code===1000 && reason.toString()==='leave'
    presence(id)
    if(!Object.keys(c.clients).length) c.expire=setTimeout(()=>{
      // Reclaim idle sockets without ending a take still running in browsers.
      if(r.mode!=='remote') stop(id,'Session disconnected.')
      channels.delete(id)
    },c.active?.isolated?5000:60000).unref()
  })
})
setInterval(()=>{
  for(const ws of wss.clients) {
    if(!ws.alive) ws.terminate()
    else {ws.alive=false; ws.ping()}
  }
},15000).unref()
server.listen(+PORT,local?'127.0.0.1':(process.env.BIND_ADDRESS||'0.0.0.0'),()=>console.log('GAH Studio ready at '+origin+'\nStorage: '+data))
