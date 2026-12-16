import { GPU_GUARDS } from "./settings.js";
import type { GuestExpiry } from "./expiry.js";

// Vast injects an instance-only credential. Preserve it through a pipe across
// a clean exec (not an argument or environment entry). Only the supervisor
// consumes it. Neither Stella's key nor a team key ever goes to a rental.
export const vastCommand = (packed: string) => `
import os,sys,json
fd,w=os.pipe()
os.set_inheritable(fd,True)
os.write(w,json.dumps([os.getenv('CONTAINER_ID'),os.getenv('CONTAINER_API_KEY')]).encode())
os.close(w)
env=dict(LANG='C.UTF-8',HOME='/root',PATH='/usr/local/nvidia/bin:/usr/local/cuda/bin:/opt/conda/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',LD_LIBRARY_PATH='/usr/local/nvidia/lib:/usr/local/nvidia/lib64')
os.execve(sys.executable,[sys.executable,'-I','-S','-c',"import os,sys,json,base64,gzip;fd="+str(fd)+";exec(gzip.decompress(base64.b64decode('${packed}')))"],env)
`;

// Absolute initial expiry also covers container restarts. Then bound every
// extension by monotonic elapsed time, the fresh funded deadline and the
// maximum allowed silence. A read-only pulse cannot renew the lease itself.
export const watchVast = (expiry: GuestExpiry) => `
import http.client,signal,time
_max=${GPU_GUARDS.maxSilenceSeconds}
_period=${GPU_GUARDS.heartbeatSeconds}
_timeout=${GPU_GUARDS.guestHttpTimeoutSeconds}
_initial=${expiry.until}
_boot_deadline=time.monotonic()+min(_max,max(0,_initial/1000-time.time()))
def _heartbeat(deadline):
    start=time.monotonic()
    if start>=deadline:return deadline
    c=http.client.HTTPSConnection(${JSON.stringify(expiry.host)},timeout=min(_timeout,max(.05,deadline-start)))
    try:
        c.request('POST','/api/gpu/heartbeat',body=b'',headers={'Authorization':${JSON.stringify("Bearer " + expiry.capability)}})
        r=c.getresponse()
        if r.status!=200:return deadline
        d=json.loads(r.read(256))
        span=(int(d['until'])-int(d['now']))/1000
        return start+max(0,min(_max,span)) if time.monotonic()<deadline else deadline
    except Exception:return deadline
    finally:c.close()

class _Expired(BaseException):pass
def _interrupt(*_):raise _Expired()
def _exit(*_):os._exit(1)

def _supervise():
    identity=json.loads(os.read(fd,4096));os.close(fd)
    ident,key=identity
    if not ident or not str(ident).isdecimal() or not key:sys.exit(1)
    deadline=_boot_deadline
    # Socket timeouts do not cover DNS, slow reads or a hung TLS peer.
    signal.signal(signal.SIGALRM,_interrupt)
    try:
        while time.monotonic()<deadline:
            signal.setitimer(signal.ITIMER_REAL,max(.001,deadline-time.monotonic()))
            deadline=_heartbeat(deadline)
            signal.setitimer(signal.ITIMER_REAL,0)
            time.sleep(max(0,min(_period,deadline-time.monotonic())))
    except _Expired:pass
    # Shut down SSH now. Bound retries as well: exiting the supervisor ends
    # the container (including detached sessions) even if Vast is offline.
    signal.signal(signal.SIGALRM,_exit)
    signal.alarm(${GPU_GUARDS.guestShutdownSeconds})
    try:os.killpg(_child,signal.SIGKILL)
    except OSError:pass
    while True:
        c=http.client.HTTPSConnection('console.vast.ai',timeout=_timeout)
        try:
            c.request('DELETE','/api/v0/instances/'+ident+'/',body=b'{}',headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
            r=c.getresponse()
            if r.status==404 or (r.status==200 and json.loads(r.read(4096)).get('success')):sys.exit(0)
        except Exception:pass
        finally:c.close()
        time.sleep(${GPU_GUARDS.destroyRetrySeconds})

_child=os.fork()
if _child:
    _supervise()
    sys.exit(1)
os.close(fd)
os.setsid()
`;
