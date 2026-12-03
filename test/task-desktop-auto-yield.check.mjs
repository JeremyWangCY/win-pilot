import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {randomUUID} from 'node:crypto'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {createTaskDesktopProvider} from '../lib/task-desktop.js'
import {controlCoordinator,createControlCoordinator} from '../lib/control-session.js'

// No real process may start: every host below is an in-memory fixture.
const originalSpawn=childProcess.spawn
childProcess.spawn=()=>{throw new Error('REAL PROCESS START FORBIDDEN IN MOCK TEST')}
syncBuiltinESMExports()
Object.assign(controlCoordinator,createControlCoordinator({lockName:`\\\\.\\pipe\\task-desktop-auto-yield-test-${randomUUID()}`}))

const consoleOnly={ok:true,remote_active:false,console_active:true,child_session_present:false,child_session_id:null,child_sessions_enabled:true,
  sessions:[{session_id:1,user:'me',state:0,child_session:false,client_protocol_type:0,remote:false}],child_session_streamers:[],remote_control_processes:[]}
const remoteServing={...consoleOnly,remote_control_processes:[{name:'GameViewerServer',process_id:4242,session_id:1,established:2,non_https:0,udp:4}]}

function fixture({sid=5,holdExecute=false}={}) {
  const seen=[]
  let proc,instance,spawns=0
  const emit=value=>proc.stdout.write(JSON.stringify(value)+'\n')
  const state=()=>({ok:true,instance_id:instance,preview_only:false,windows_session_id:sid,parent_windows_session_id:1,worker_ready:true,paused:false,connected:true})
  const spawn=(_file,args)=>{
    spawns++
    instance=args.at(-1)
    proc=new EventEmitter()
    proc.stdout=new PassThrough()
    proc.stderr=new PassThrough()
    proc.stdin=new PassThrough()
    proc.exitCode=null
    proc.stdout.on('error',()=>{})
    proc.stderr.on('error',()=>{})
    proc.stdin.on('error',()=>{})
    proc.kill=()=>{queueMicrotask(()=>{proc.exitCode=0;proc.emit('exit',0);proc.stdout.end();proc.emit('close',0)});return true}
    let buffer=''
    proc.stdin.on('data',chunk=>{
      buffer+=chunk
      let end
      while((end=buffer.indexOf('\n'))>=0){
        const req=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);seen.push(req)
        if(req.command==='execute'&&holdExecute)continue
        const result=req.command==='execute'?{ok:true,action:req.request.action,outcome:'completed'}:state()
        if(req.command==='close'){
          queueMicrotask(()=>{
            emit({id:req.id,result})
            emit({event:'closed',instance_id:instance,result:{ok:true,cleanup_confirmed:true}})
            proc.exitCode=0
            proc.emit('exit',0)
            proc.stdout.end()
            proc.emit('close',0)
          })
        }else queueMicrotask(()=>emit({id:req.id,result}))
      }
    })
    return proc
  }
  return {
    spawn,seen,
    get proc(){return proc},
    get instance(){return instance},
    get spawns(){return spawns},
    emit,
    emitRemoteYield({cleanupConfirmed=true,omitClosed=false,exitBeforeStdout=false,instanceId}={}) {
      const target=proc,id=instanceId??instance
      const sendEvents=()=>{
        target.stdout.write(JSON.stringify({
          event:'remote_yield',
          instance_id:id,
          reason:'owned_session_exposed',
          streamers:[{name:'GameViewerServer',process_id:4242,session_id:sid,established:2,non_https:0,udp:4}],
        })+'\n')
        if(!omitClosed){
          target.stdout.write(JSON.stringify({
            event:'closed',
            instance_id:id,
            recoverable:true,
            result:{ok:cleanupConfirmed,cleanup_confirmed:cleanupConfirmed,...(!cleanupConfirmed?{message:'logoff unconfirmed'}:{})},
          })+'\n')
        }
      }
      if(exitBeforeStdout){
        target.exitCode=0
        target.emit('exit',0)
        sendEvents()
        target.stdout.end()
        target.emit('close',0)
      }else{
        sendEvents()
        target.exitCode=0
        target.emit('exit',0)
        target.stdout.end()
        target.emit('close',0)
      }
    },
    emitIdleClosed({idleSeconds=300,cleanupConfirmed=true,omitClosed=false}={}) {
      const target=proc,id=instance
      target.stdout.write(JSON.stringify({event:'idle_closed',instance_id:id,idle_seconds:idleSeconds})+'\n')
      if(!omitClosed){
        target.stdout.write(JSON.stringify({
          event:'closed',
          instance_id:id,
          recoverable:true,
          result:{ok:cleanupConfirmed,cleanup_confirmed:cleanupConfirmed},
        })+'\n')
      }
      target.exitCode=0
      target.emit('exit',0)
      target.stdout.end()
      target.emit('close',0)
    },
  }
}

// 1. remote_yield with confirmed cleanup resets cleanly to idle, stores lastAutoCloseReason,
//    respects remoteConflict while remote is still attached, requires observation before input,
//    and allows seamless reopen once remote disconnects.
{
  let sessionState=consoleOnly
  const f=fixture()
  const p=createTaskDesktopProvider({spawn:f.spawn,inspectHost:()=>({available:true}),inspectSessions:()=>sessionState})
  assert.equal((await p.execute('list_windows')).ok,true)
  assert.equal(f.spawns,1)

  const waitedClose=p.waitForClose()
  sessionState=remoteServing
  f.emitRemoteYield()
  await waitedClose

  assert.equal(p.isTerminal(),false,'remote_yield with confirmed cleanup must NOT leave provider terminal')
  assert.equal(p.getState(),null,'provider state resets to idle (null)')
  assert.equal(p.getLastAutoCloseReason(),'remote_yield')

  const status=await p.command('status')
  assert.equal(status.ok,true)
  assert.equal(status.state,'idle')
  assert.equal(status.last_auto_close_reason,'remote_yield')
  assert.equal(status.last_auto_close?.reason,'owned_session_exposed')
  assert.equal(status.last_auto_close?.streamers?.[0]?.name,'GameViewerServer')

  // Mutation immediately after auto-yield requires re-observation.
  const mutationBlocked=await p.execute('click',{x:10,y:10})
  assert.equal(mutationBlocked.error_code,'task_desktop_reobserve_required')
  assert.equal(f.spawns,1,'blocked mutation must not spawn a host')

  // Reopen is still guarded while remote control remains active.
  const stillRemote=await p.execute('list_windows')
  assert.equal(stillRemote.ok,false)
  assert.equal(stillRemote.error_code,'task_desktop_remote_in_use')
  assert.equal(f.spawns,1)

  // Once remote disconnects, observation seamlessly spawns a fresh host and clears lastAutoCloseReason.
  sessionState=consoleOnly
  assert.equal((await p.execute('list_windows')).ok,true,'observation after remote disconnect reopens cleanly')
  assert.equal(f.spawns,2)
  assert.equal(p.getLastAutoCloseReason(),null)
  assert.equal((await p.execute('click',{x:10,y:10})).ok,true,'mutation succeeds after fresh observation')
  await p.close()
}

// 2. idle_closed with confirmed cleanup resets cleanly to idle and allows subsequent reopen via open() or execute().
{
  const f=fixture()
  const p=createTaskDesktopProvider({spawn:f.spawn,inspectHost:()=>({available:true}),inspectSessions:()=>consoleOnly})
  assert.equal((await p.command('open')).ok,true)
  assert.equal(f.spawns,1)

  f.emitIdleClosed({idleSeconds:305})

  assert.equal(p.isTerminal(),false,'idle_closed with confirmed cleanup must reset to idle')
  assert.equal(p.getState(),null)
  assert.equal(p.getLastAutoCloseReason(),'idle_closed')

  const status=await p.command('status')
  assert.equal(status.ok,true)
  assert.equal(status.state,'idle')
  assert.equal(status.last_auto_close_reason,'idle_closed')
  assert.equal(status.last_auto_close?.idle_seconds,305)

  // Reopen via explicit command('open') works cleanly.
  const reopened=await p.command('open')
  assert.equal(reopened.ok,true,'reopen via command(open) must succeed after idle_closed')
  assert.equal(f.spawns,2)
  assert.equal(p.getLastAutoCloseReason(),null)
  await p.close()
}

// 3. Buffered stdout (exit before stdout drains remote_yield + closed) still resets cleanly to idle on close.
{
  const f=fixture()
  const p=createTaskDesktopProvider({spawn:f.spawn,inspectHost:()=>({available:true}),inspectSessions:()=>consoleOnly})
  assert.equal((await p.execute('list_windows')).ok,true)

  f.emitRemoteYield({exitBeforeStdout:true})
  assert.equal(p.isTerminal(),false)
  assert.equal(p.getLastAutoCloseReason(),'remote_yield')
  assert.equal((await p.execute('screenshot')).ok,true)
  assert.equal(f.spawns,2)
  await p.close()
}

// 4. Unconfirmed cleanup after remote_yield or idle_closed MUST NOT reset to idle.
for(const mode of ['omitClosed','unconfirmedAck']){
  const f=fixture()
  const p=createTaskDesktopProvider({spawn:f.spawn,inspectHost:()=>({available:true}),inspectSessions:()=>consoleOnly})
  assert.equal((await p.execute('list_windows')).ok,true)

  if(mode==='omitClosed') f.emitRemoteYield({omitClosed:true})
  else f.emitIdleClosed({cleanupConfirmed:false})

  assert.equal(p.isTerminal(),true,`unconfirmed auto-close (${mode}) must stay terminal`)
  assert.equal(p.getLastAutoCloseReason(),null)
  const blocked=await p.execute('list_windows')
  assert.equal(blocked.ok,false)
  assert.equal(blocked.error_code,'task_desktop_cleanup_unconfirmed')
  assert.equal(f.spawns,1,'must not spawn a second host when cleanup was unconfirmed')
  await assert.rejects(p.close(),/without confirming session cleanup|logoff unconfirmed/)
}

// 5. In-flight mutation interrupted by remote_yield returns outcome:'unknown' and is never replayed.
{
  const f=fixture({holdExecute:true})
  const p=createTaskDesktopProvider({spawn:f.spawn,inspectHost:()=>({available:true}),inspectSessions:()=>consoleOnly})
  const active=p.execute('type_text',{text:'do-not-replay'})
  while(!f.seen.some(x=>x.command==='execute'))await new Promise(resolve=>setTimeout(resolve,1))

  f.emitRemoteYield()
  const interrupted=await active
  assert.equal(interrupted.ok,false)
  assert.equal(interrupted.outcome,'unknown','in-flight mutation interrupted by remote_yield must report unknown outcome')
  assert.equal(p.isTerminal(),false,'provider resets to idle after confirmed remote_yield')
  assert.equal(p.getLastAutoCloseReason(),'remote_yield')
  assert.equal((await p.execute('click',{x:1,y:2})).error_code,'task_desktop_reobserve_required')
  assert.equal(f.seen.filter(x=>x.command==='execute'&&x.request?.action==='type_text').length,1,'interrupted input is never replayed')
  await p.close()
}

// 6. Identity mismatch on remote_yield is rejected and never resets cleanly.
{
  const f=fixture()
  const p=createTaskDesktopProvider({spawn:f.spawn,inspectHost:()=>({available:true}),inspectSessions:()=>consoleOnly})
  assert.equal((await p.execute('list_windows')).ok,true)
  f.emitRemoteYield({instanceId:'wrong-instance-id'})
  await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(p.isTerminal(),true,'mismatched instance_id must remain terminal')
  assert.equal(p.getLastAutoCloseReason(),null)
}

console.log('task desktop auto-yield and idle-reclaim check PASSED')
childProcess.spawn=originalSpawn
syncBuiltinESMExports()
