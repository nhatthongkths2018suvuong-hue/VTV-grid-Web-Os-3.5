# Đóng gói ipk cho LG webOS (định dạng giống ares-package): python3 build_ipk.py  ->  out/<id>_<version>_all.ipk
import os, io, tarfile, gzip, time, json
SRC=os.path.dirname(os.path.abspath(__file__)); OUT=os.path.join(SRC,'out'); os.makedirs(OUT,exist_ok=True)
_info=json.load(open(os.path.join(SRC,'app','appinfo.json'),encoding='utf-8'))
ID=_info['id']; VER=_info['version']; SVC=ID+'.service'   # phiên bản lấy từ app/appinfo.json
MT=int(time.time())
files={}   # path -> (bytes, mode)
def add(path,data,mode=0o644): files[path]=(data,mode)
for f in sorted(os.listdir(SRC+'/app')):
    add(f'./usr/palm/applications/{ID}/{f}',open(f'{SRC}/app/{f}','rb').read())
for f in sorted(os.listdir(SRC+'/svc')):
    add(f'./usr/palm/services/{SVC}/{f}',open(f'{SRC}/svc/{f}','rb').read())
role=json.dumps({"role":{"exeName":"/usr/bin/run-js-service","type":"regular","allowedNames":[SVC]},
 "permissions":[{"service":SVC,"inbound":["*"],"outbound":["*"]}]},indent=2).encode()
svc=f"[D-BUS Service]\nName={SVC}\nExec=/usr/bin/run-js-service -n /usr/palm/services/{SVC}\nType=dynamic\n".encode()
for k in ('prv','pub'):
    add(f'./usr/palm/ls2/roles/{k}/{SVC}.json',role)
    add(f'./usr/palm/ls2/services/{k}/{SVC}.service',svc)
add(f'./usr/palm/packages/{ID}/packageinfo.json',json.dumps({"app":ID,"service":SVC,"id":ID,"version":VER},indent=2).encode())
size=sum(len(d) for d,_ in files.values())//1024+1
control=f"Package: {ID}\nVersion: {VER}\nSection: misc\nPriority: optional\nArchitecture: all\nInstalled-Size: {size}\nMaintainer: VTV Grid <noreply@example.com>\nDescription: VTV Grid for webOS\nwebOS-Package-Format-Version: 2\nwebOS-Packager-Version: 1.0.0\n".encode()

def mktar(entries, gzname):
    raw=io.BytesIO()
    with tarfile.open(fileobj=raw,mode='w',format=tarfile.USTAR_FORMAT) as t:
        items={'./':None}
        for p in entries:
            parts=p.split('/')[1:-1]
            for i in range(1,len(parts)+1): items['./'+'/'.join(parts[:i])+'/']=None
            items[p]=entries[p]
        for name in sorted(items):
            if items[name] is None:
                ti=tarfile.TarInfo(name); ti.type=tarfile.DIRTYPE; ti.mode=0o755
                ti.mtime=MT; ti.uname=ti.gname='root'; t.addfile(ti)
            else:
                data,mode=items[name]
                ti=tarfile.TarInfo(name); ti.size=len(data); ti.mode=mode
                ti.mtime=MT; ti.uname=ti.gname='root'; t.addfile(ti,io.BytesIO(data))
    gz=io.BytesIO()
    with gzip.GzipFile(filename=gzname,fileobj=gz,mode='wb',mtime=MT) as g: g.write(raw.getvalue())
    return gz.getvalue()
ctl=mktar({'./control':(control,0o644)},'control.tar'); dat=mktar(files,'data.tar')
def member(name,data):
    h=f"{name:<16}{MT:<12}{0:<6}{0:<6}{'100644':<8}{len(data):<10}`\n".encode()
    assert len(h)==60
    return h+data+(b'\n' if len(data)%2 else b'')
ipk=b'!<arch>\n'+member('debian-binary',b'2.0\n')+member('control.tar.gz',ctl)+member('data.tar.gz',dat)
open(f'{OUT}/{ID}_{VER}_all.ipk','wb').write(ipk)
print('ipk',len(ipk),'bytes')
