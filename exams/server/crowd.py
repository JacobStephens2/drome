# argv: db, members, events each. Everyone in one group, each holding many small events.
import sys,threading
src=open('dos.py').read().split("k,t=guest()")[0]; exec(src)
M,E=int(sys.argv[2]),int(sys.argv[3]); now=int(time.time()); toks=[guest()[1] for _ in range(M)]
_,g=call('POST','/groups',toks[0],{'name':'g','display_name':'o'})
for t in toks[1:]: call('POST','/groups/join',t,{'invite_code':g['invite_code'],'display_name':'m'})
for t in toks:
    cid=str(uuid.uuid4()); done=0
    chal={'id':cid,'created_at':{'epoch_secs':now,'tz_offset_secs':0},'ruleset':'flexible','start_date':time.strftime('%Y-%m-%d'),'length_days':75,'day_cutoff_minutes':240,'waking_start_minutes':420,'waking_end_minutes':1320,'initial_water_goal_ml':3785,'diet_description':None,'current_book':None,'active':True}
    while done<E:
        n=min(500,E-done)
        evs=[{'uuid':str(uuid.uuid4()),'challenge_id':cid,'logged_at_epoch':now-10-i,'tz_offset_secs':0,'effective_date':None,'kind':'water_add','payload_json':'{"ml":250}','schema_version':2} for i in range(n)]
        s,b=call('POST','/sync',t,{'device_id':'d','last_server_seq':0,'events':evs,'config':{'challenge':{'updated_at_epoch':now,'device_id':'d','challenge':chal}} if done==0 else {}})
        assert s==200,(s,b); done+=n
def look(): 
    a=time.time(); s,_=call('GET','/groups/'+g['id'],toks[0]); times.append(time.time()-a); assert s==200
for label in ('cold','warm'):
    times=[]; ths=[threading.Thread(target=look) for _ in range(5)]; [x.start() for x in ths]; worst=0
    while any(x.is_alive() for x in ths):
        a=time.time(); urllib.request.urlopen(B+'/healthz',timeout=300).read(); worst=max(worst,time.time()-a); time.sleep(.01)
    print(label,'5 parallel group reads, slowest %.3fs; healthz worst %.3fs'%(max(times),worst))
