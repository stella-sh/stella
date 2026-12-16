// A rental dials out. There is no SSH key, account credential, listening
// socket or Drive mount. Even the one-lease callback cannot extend the clock,
// rent a machine, access other tasks, or bill the owner. Treat it as untrusted.
export const bootstrap = (url: string, id: string, token: string): string => `
import os,sys,subprocess,signal,json,urllib.request,time,tempfile,pathlib,base64,ctypes
URL,LEASE,TOKEN = ${JSON.stringify([url, id, token])}
ROOT = pathlib.Path('/workspace')
ROOT.mkdir(exist_ok=True)
os.chdir(ROOT)
os.chown(ROOT, 10001, 10001)
# No account or pod credentials in the environment, including on subprocesses.
for name in list(os.environ):
    if name not in ('PATH','LD_LIBRARY_PATH','CUDA_HOME','LANG','NVIDIA_VISIBLE_DEVICES','NVIDIA_DRIVER_CAPABILITIES'):
        del os.environ[name]
os.environ['HOME'] = str(ROOT)
os.setgroups([])
os.setgid(10001)
os.setuid(10001)
if ctypes.CDLL(None).prctl(38,1,0,0,0) != 0: sys.exit(1) # no_new_privs

def output(f):
    f.seek(0)
    b=f.read(32769)
    return b[:32768].decode('utf8','replace') + (' [truncated]' if len(b)>32768 else '')

def execute(op):
    if op['action']=='exec':
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            p=subprocess.Popen(['/bin/bash','-c',op['command']], stdin=subprocess.DEVNULL, stdout=out, stderr=err, start_new_session=True)
            try:
                code=p.wait(timeout=op.get('timeoutSec',600))
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait()
                code=124
            return dict(exitCode=code,stdout=output(out),stderr=output(err))
    path=(ROOT/op['path']).resolve()
    if ROOT not in path.parents: raise ValueError('Use a file inside /workspace.')
    start=op['offset']
    if op['action']=='download':
        with path.open('rb') as f:
            f.seek(start)
            data=f.read(op['limit'])
            return dict(data=base64.b64encode(data).decode(),eof=not f.read(1))
    path.parent.mkdir(parents=True,exist_ok=True)
    tmp=path.with_name('.stella-'+op['transferId'])
    with tmp.open('xb' if not start else 'ab') as f:
        if f.tell()!=start: raise ValueError('Unexpected chunk offset.')
        f.write(base64.b64decode(op['data'],validate=True))
    if op['final']: os.replace(tmp,path)
    return {}

def call(payload,probe=False):
    req=urllib.request.Request(URL,data=json.dumps(dict(leaseId=LEASE,**payload)).encode(),headers={'Authorization':'Bearer '+TOKEN,'Content-Type':'application/json'})
    with urllib.request.urlopen(req,timeout=25) as r:
        if not probe: return json.load(r)
        return len(r.read())

def quota(name,default,divisor=1):
    try:
        v=pathlib.Path('/sys/fs/cgroup/'+name).read_text().split()
        return min(default, int(v[0])/(int(v[1]) if len(v)>1 else divisor))
    except Exception: return default

def health():
    cuda=ctypes.CDLL('libcuda.so.1')
    count=ctypes.c_int()
    if cuda.cuInit(0) or cuda.cuDeviceGetCount(ctypes.byref(count)) or not count.value: raise ValueError('GPU not visible')
    # CUDA reports the devices actually exposed to this job. BAR1 isn't
    # supported by --query-gpu on all drivers; use the XML report instead.
    gpus,vram,bar=[],[],[0]*count.value
    for i in range(count.value):
        device=ctypes.c_int()
        name=ctypes.create_string_buffer(128)
        memory=ctypes.c_size_t()
        if cuda.cuDeviceGet(ctypes.byref(device),i) or cuda.cuDeviceGetName(name,len(name),device) or cuda.cuDeviceTotalMem_v2(ctypes.byref(memory),device): raise ValueError('GPU properties unavailable')
        gpus.append(name.value.decode())
        vram.append(memory.value//1048576)
    try:
        import xml.etree.ElementTree as ET
        xml=ET.fromstring(subprocess.check_output(['nvidia-smi','-q','-x'],timeout=12))
        for i,g in enumerate(xml.findall('gpu')[:count.value]):
            bar[i]=int(g.findtext('bar1_memory_usage/total','0').split()[0])
    except Exception: pass
    disk=os.statvfs(ROOT)
    ram=os.sysconf('SC_PHYS_PAGES')*os.sysconf('SC_PAGE_SIZE')/1e9
    with tempfile.TemporaryFile(dir=ROOT) as f:
        f.write(b'x'*1048576)
        f.flush()
        os.fsync(f.fileno())
    t=time.monotonic()
    size=call(dict(probe=True),True)
    if size!=524288: raise ValueError('Network probe failed')
    speed=round(8*size/1e6/(time.monotonic()-t),2)
    return dict(networkMbps=speed,diskGb=round(disk.f_bavail*disk.f_frsize/1e9,2),ramGb=round(quota('memory.max',ram,1e9),2),cpuCores=quota('cpu.max',len(os.sched_getaffinity(0))),gpus=gpus,vramMb=vram,bar1Mb=bar)

try: reply=dict(health=health())
except Exception as e: reply=dict(unhealthy=type(e).__name__)
# Retry delivery, not execution. No idle timeout: a background job may run
# unattended for hours. The server renews the user's hold independently.
while True:
    try: cmd=call(reply)
    except Exception:
        time.sleep(2)
        continue
    if cmd.get('stop'): break
    if 'operationId' not in cmd:
        reply={}
        time.sleep(0.2)
        continue
    if reply.get('operationId')==cmd['operationId']: continue
    try: result=execute(cmd['op'])
    except Exception as e: result=dict(message=str(e)[:300])
    reply=dict(operationId=cmd['operationId'],result=result)
`;
