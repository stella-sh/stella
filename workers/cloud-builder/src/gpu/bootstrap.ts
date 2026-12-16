// Only sshd listens. The task gets a pinned host key, not an account key,
// agent socket, mount, or privileged Stella callback. No command relay.
export const bootstrap = (publicKey: string, hostSecret: string): string => `
import os,sys,subprocess,json,tempfile,pathlib,ctypes
ROOT=pathlib.Path('/workspace')
ROOT.mkdir(exist_ok=True)
os.chdir(ROOT)
os.umask(0o077)
for name in list(os.environ):
    if name not in ('PATH','LD_LIBRARY_PATH','CUDA_HOME','LANG','NVIDIA_VISIBLE_DEVICES','NVIDIA_DRIVER_CAPABILITIES'):
        del os.environ[name]
os.environ['HOME']='/root'
run=pathlib.Path('/run/stella')
run.mkdir(mode=0o700,parents=True,exist_ok=True)
(run/'authorized_keys').write_text(${JSON.stringify(publicKey + "\n")})
(run/'host').write_text(${JSON.stringify(hostSecret)})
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
    return dict(diskGb=round(disk.f_bavail*disk.f_frsize/1e9,2),ramGb=round(quota('memory.max',ram,1e9),2),cpuCores=quota('cpu.max',len(os.sched_getaffinity(0))),gpus=gpus,vramMb=vram,bar1Mb=bar)

# Package installation must never start the distribution's default SSH
# service (or accept provider account keys). Use only the image OS sources.
os.umask(0o022)
os.environ['DEBIAN_FRONTEND']='noninteractive'
policy=pathlib.Path('/usr/sbin/policy-rc.d')
policy.write_text('#!/bin/sh\\nexit 101\\n')
policy.chmod(0o755)
apt=['apt-get','-qq','-o','Acquire::Retries=2','-o','Acquire::http::Timeout=10']
sources=pathlib.Path('/etc/apt/sources.list.d/ubuntu.sources')
if sources.exists() or pathlib.Path('/etc/apt/sources.list').exists():
    apt+=['-o','Dir::Etc::SourceList='+str(sources if sources.exists() else '/etc/apt/sources.list'),'-o','Dir::Etc::SourceParts=-']
subprocess.run(apt+['update'],check=True,timeout=50)
subprocess.run(apt+['install','-y','--no-install-recommends','openssh-server','rsync','tmux'],check=True,timeout=60)
subprocess.run(['usermod','-p','*','root'],check=True)
pathlib.Path('/run/sshd').mkdir(mode=0o755,parents=True,exist_ok=True)
config='''Port 22
HostKey /run/stella/host
AuthorizedKeysFile /run/stella/authorized_keys
PidFile /run/stella/sshd.pid
AllowUsers root
PermitRootLogin prohibit-password
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PermitUserEnvironment no
AllowAgentForwarding no
AllowTcpForwarding yes
GatewayPorts no
Subsystem sftp internal-sftp
SetEnv PATH=/opt/conda/bin:/usr/local/nvidia/bin:/usr/local/cuda/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
'''
(run/'sshd_config').write_text(config)
(run/'health.json').write_text(json.dumps(health())+'\\n')
os.execv('/usr/sbin/sshd',['/usr/sbin/sshd','-D','-e','-f',str(run/'sshd_config')])
`;
