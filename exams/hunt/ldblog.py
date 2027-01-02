import sys,struct
T=[]
for i in range(256):
    c=i
    for _ in range(8): c=(c>>1)^(0x82F63B78 if c&1 else 0)
    T.append(c)
def crc(b):
    c=0xffffffff
    for x in b: c=(c>>8)^T[(c^x)&255]
    return c^0xffffffff
def unmask(m): m=(m-0xa282ead8)&0xffffffff; return ((m>>17)|(m<<15))&0xffffffff
for f in sys.argv[1:]:
    d=open(f,'rb').read(); off=0; bad=[]; n=0; prev=None
    while off<len(d):
        left=32768-off%32768
        if left<7: off+=left; continue
        if off+7>len(d): bad.append((off,'short header')); break
        m,l,t=struct.unpack('<IHB',d[off:off+7])
        if t==0 and l==0: bad.append((off,'zeros')); off+=left; continue
        p=d[off+7:off+7+l]
        if len(p)<l: bad.append((off,'short payload',t,l,len(p))); break
        ok=crc(d[off+6:off+7]+p)==unmask(m)
        if (prev in(2,3)) != (t in (3,4)): bad.append((off,'sequence',prev,t))
        pv=prev; prev={1:None,4:None,2:2,3:3}.get(t,'?')
        if not ok:
            z=len(p)-len(p.rstrip(b'\0')); bad.append((off,'CRC',t,l,'zero tail',z)); off+=7+l if l<=left-7 else left; continue
        n+=1; off+=7+l
    print(f.split('/')[-5:],len(d),'records',n,'BAD',bad[:6],len(bad))
