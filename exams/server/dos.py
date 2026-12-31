import json,os,base64,time,uuid,urllib.request,threading,sys
B='http://127.0.0.1:18099'
def call(m,p,tok=None,body=None):
    r=urllib.request.Request(B+'/v1'+p,method=m,data=None if body is None else json.dumps(body).encode())
    if body is not None: r.add_header('content-type','application/json')
    if tok: r.add_header('authorization','Bearer '+tok)
    try:
        with urllib.request.urlopen(r,timeout=120) as f:
            t=f.read(); return f.status, json.loads(t) if t else None
    except urllib.error.HTTPError as e: return e.code, e.read()[:200]
def guest():
    k=base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip('=')
    s,b=call('POST','/auth/guest',None,{'guest_key':k}); return k,b['access_token']
k,t=guest()
db=sys.argv[1]
size=lambda: sum(os.path.getsize(db+x) for x in ('','-wal') if os.path.exists(db+x))
now=int(time.time())
cid=str(uuid.uuid4())
chal={'id':cid,'created_at':{'epoch_secs':now,'tz_offset_secs':0},'ruleset':'flexible','start_date':time.strftime('%Y-%m-%d'),'length_days':75,'day_cutoff_minutes':240,'waking_start_minutes':420,'waking_end_minutes':1320,'initial_water_goal_ml':3785,'diet_description':None,'current_book':None,'active':True}
cfg={'challenge':{'updated_at_epoch':now,'device_id':'d','challenge':chal}}
def ev(pad): 
    p={'duration_min':45,'outdoor':True,'note':'x'*pad}
    return {'uuid':str(uuid.uuid4()),'challenge_id':cid,'logged_at_epoch':now,'tz_offset_secs':0,'effective_date':None,'kind':'workout','payload_json':json.dumps(p),'schema_version':1}
s0=size();t0=time.time();N=int(sys.argv[2])
for i in range(N):
    s,b=call('POST','/sync',t,{'device_id':'d','last_server_seq':0,'events':[ev(3900) for _ in range(490)],'config':cfg if i==0 else {}})
    if s!=200: print(i,s,b); break
print('sent',i+1,'syncs in %.1fs, db grew %.0f MB'%(time.time()-t0,(size()-s0)/1e6))
s,g=call('POST','/groups',t,{'name':'g','display_name':'n'})
gid=g['id']
def look():
    a=time.time(); s,_=call('GET','/groups/'+gid,t); print('GET group',s,'%.2fs'%(time.time()-a))
ths=[threading.Thread(target=look) for _ in range(5)]
[x.start() for x in ths]; time.sleep(0.05)
a=time.time(); urllib.request.urlopen(B+'/healthz',timeout=300).read(); print('healthz waited %.2fs'%(time.time()-a))
[x.join() for x in ths]
# sessions for a known key are free
con=__import__('sqlite3').connect('file:'+db+'?mode=ro',uri=True)
for _ in range(20): call('POST','/auth/guest',None,{'guest_key':k})
print('sessions for one guest',con.execute('select count(*) from session').fetchone())
