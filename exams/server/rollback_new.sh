set -u
NEW=../../phaseb/after-server; OLD=tgt_main/debug/drome-server
rm -rf rb2; mkdir rb2; export DROME_DB=$PWD/rb2/s.db DROME_BIND=127.0.0.1:18097 DROME_SIGNUP_NOTIFY_TO= DROME_DEV_AUTH=1
B=http://127.0.0.1:18097/v1
run(){ env "${@:2}" $1 >>rb2/log 2>&1 & P=$!; sleep 1.2; }
j(){ curl -sS -w ' [%{http_code}]' -X $1 $B$2 ${3:+-H "authorization: Bearer $3"} ${4:+-H 'content-type: application/json' -d "$4"}; }
tok(){ j POST /auth/dev "" "{\"account_key\":\"$1\"}" | sed 's/.*access_token":"\([^"]*\).*/\1/'; }
PASS="GROUP_PASS_ENABLED=1 STRIPE_SECRET_KEY=dummy STRIPE_WEBHOOK_SECRET=s3"
run $NEW $PASS
O=$(tok org); G=$(j POST /groups $O '{"name":"g","display_name":"Org","can_wait":true}'); ID=$(sed 's/.*"id":"\([^"]*\).*/\1/'<<<$G); C=$(sed 's/.*invite_code":"\([^"]*\).*/\1/'<<<$G)
for i in 1 2 3 4; do j POST /groups/join $(tok m$i) "{\"invite_code\":\"$C\",\"display_name\":\"m$i\",\"can_wait\":true}" >/dev/null; done
W=$(tok wait1); echo "wait1 joins (new): $(j POST /groups/join $W "{\"invite_code\":\"$C\",\"display_name\":\"w1\",\"can_wait\":true}")"
V=$(tok wait2); echo "wait2 joins (new): $(j POST /groups/join $V "{\"invite_code\":\"$C\",\"display_name\":\"w2\",\"can_wait\":true}")"
kill $P; wait $P 2>/dev/null
echo "== roll back to origin/main"; run $OLD A=1
echo "healthz $(curl -s http://127.0.0.1:18097/healthz)"
echo "wait2 deletes account (old): $(j DELETE /account $V)"
echo "wait1 joins again (old): $(j POST /groups/join $W "{\"invite_code\":\"$C\",\"display_name\":\"w1\",\"can_wait\":true}")"
kill $P; wait $P 2>/dev/null
echo "== roll forward, pass on"; run $NEW $PASS
echo "healthz $(curl -s http://127.0.0.1:18097/healthz)"
T=$(date +%s); BODY="{\"id\":\"evt_1\",\"type\":\"checkout.session.completed\",\"data\":{\"object\":{\"id\":\"cs_1\",\"payment_status\":\"paid\",\"amount_total\":1900,\"currency\":\"usd\",\"client_reference_id\":\"$ID\",\"payment_intent\":\"pi_1\",\"metadata\":{\"product\":\"drome_group_pass\",\"group_id\":\"$ID\"}}}}"
SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac s3 | sed 's/.* //')
echo "payment webhook: $(curl -sS -w ' [%{http_code}]' -H "stripe-signature: t=$T,v1=$SIG" -d "$BODY" $B/stripe/webhook)"
echo "group pass after paying: $(j GET /groups/$ID $O | grep -o '"pass":{[^}]*}')"
kill $P; wait $P 2>/dev/null
echo "== roll forward, pass off"; run $NEW A=1; echo "healthz: $(curl -s http://127.0.0.1:18097/healthz || echo DOWN)"; tail -2 rb2/log; kill $P 2>/dev/null
