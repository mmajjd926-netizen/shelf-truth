#!/bin/bash
# Start the Shelf Truth miner API (127.0.0.1:8790) and its Cloudflare quick tunnel. Own processes only (PIDs in run/).
cd "$(dirname "$0")"
CF=/root/claude-autonomy/workspace/money/x402/cloudflared
if ! { [ -f run/server.pid ] && kill -0 "$(cat run/server.pid)" 2>/dev/null; }; then
  PORT=8790 nohup node server.mjs >> run/server.log 2>&1 9>&- & echo $! > run/server.pid; sleep 1
fi
if ! { [ -f run/tunnel.pid ] && kill -0 "$(cat run/tunnel.pid)" 2>/dev/null; }; then
  : > run/tunnel.log
  nohup "$CF" tunnel --no-autoupdate --url http://127.0.0.1:8790 >> run/tunnel.log 2>&1 9>&- & echo $! > run/tunnel.pid
  for i in $(seq 1 30); do u=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' run/tunnel.log | head -1); [ -n "$u" ] && break; sleep 1; done
  echo "$u" > run/tunnel_url.txt; echo "$(date -u +%FT%TZ) $u" >> run/tunnel_history.log
fi
echo "server $(cat run/server.pid) tunnel $(cat run/tunnel.pid) $(cat run/tunnel_url.txt)"
