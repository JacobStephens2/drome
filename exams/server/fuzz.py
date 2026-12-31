import json,os,base64,time,uuid,urllib.request,random,sys
B='http://127.0.0.1:18098'
exec(open('dos.py').read().split("k,t=guest()")[0].split("B='http")[0]); 
src=open('dos.py').read(); exec(src[src.index('def call'):src.index('k,t=guest()')])
random.seed(int(sys.argv[1]))
I=[0,1,-1,2**31-1,-2**31,2**62,2**63-1,-2**63,-2**63+1,8210298412799,-8334601228800,8210266876799,253402300799,-62135596800,int(time.time())]
T=[0,2**31-1,-2**31,-18000,86400]
D=['0000-01-01','0001-01-01','9999-12-31','2026-12-31','2026-12-01']
c=random.choice; bad={}
k,t=guest(); used=0
for n in range(700):
    if n%100==0: k,t=guest(); s,g=call('POST','/groups',t,{'name':'g','display_name':'n'}); gid=g['id']; ids=[]
    now=int(time.time())
    cid=c(ids+[str(uuid.uuid4())]); ids.append(cid)
    chal={'id':cid,'created_at':{'epoch_secs':c(I),'tz_offset_secs':c(T)},'ruleset':c(['flexible','purist']),'start_date':c(D),'length_days':c([1,75,1000]),'day_cutoff_minutes':c([0,240,1439]),'waking_start_minutes':0,'waking_end_minutes':1440,'initial_water_goal_ml':c([1,50000]),'diet_description':None,'current_book':None,'active':True}
    pay={'water_add':{'ml':10000},'day_closed':{'date':c(D)},'extra_done':{'extra_id':'x'},'cutoff_changed':{'day_cutoff_minutes':c([0,1439])},'diet_ok':{},'goal_changed':{'water_goal_ml':50000},'day_backfilled':{'date':c(D),'water':True,'outdoor_workout':True,'second_workout':True,'reading':True,'diet':True,'photo':True,'extra_ids':[]}}
    ev=[]
    for _ in range(random.randint(0,4)):
        kd=c(list(pay)); ev.append({'uuid':str(uuid.uuid4()),'challenge_id':cid,'logged_at_epoch':c(I),'tz_offset_secs':c(T),'effective_date':c([None]+D),'kind':kd,'payload_json':json.dumps(pay[kd]),'schema_version':c([1,2,1000])})
    body={'device_id':'d','last_server_seq':0,'events':ev,'config':{'challenge':{'updated_at_epoch':c(I),'device_id':c(['d','']),'challenge':chal}}}
    if len(ids)>1: body['replace_challenge_id']=c(ids)
    for what in (('POST','/sync',body),('GET','/groups/'+gid,None)):
        try: s,b=call(what[0],what[1],t,what[2])
        except Exception as e: s,b='EXC',repr(e)
        if s not in (200,400): bad.setdefault((what[1][:7],s,str(b)[:120]),body)
    if n%40==39: time.sleep(4)
for x in list(bad.items())[:8]: print(x[0], json.dumps(x[1])[:900])
print('done', call('GET','/web/config')[0], urllib.request.urlopen(B+'/healthz').read())
