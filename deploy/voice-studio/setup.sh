#!/bin/bash
# The voice studio's model and Python packages on this Mac (Apple Silicon), under var/voice-studio (about 7 GB):
# Qwen3-TTS 1.7B VoiceDesign and Base (Apache-2.0), 8-bit, run by mlx-audio (MIT), all pinned. Then set PA_VOICE_STUDIO=1 in var/runtime.env
# and restart bin/serve, which runs server.py; see docs/RUNBOOK.md「配音工作室」.
set -euo pipefail
cd "$(dirname "$0")/../.."
dir=${PA_VOICE_STUDIO_DIR:-var/voice-studio}
secrets=${PA_VOICE_STUDIO_SECRETS_FILE:-$HOME/.config/aio-agent/voice-studio.env}
mkdir -p "$dir" "$(dirname "$secrets")"
test -d "$dir/venv" || uv venv -q --python 3.12 "$dir/venv"
uv pip install -q --python "$dir/venv/bin/python" 'mlx-audio[tts]==0.6.13' soundfile librosa 'numba>=0.61' 'llvmlite>=0.44' huggingface_hub
get() { test -s "$dir/models/$1/model.safetensors" || "$dir/venv/bin/hf" download "mlx-community/Qwen3-TTS-12Hz-1.7B-$2-8bit" --revision "$3" --local-dir "$dir/models/$1" >/dev/null; }
get design VoiceDesign f90d617701d9f7f4ca499291e0b57f2b3c2fd2ee
get base Base e7dd0585652209fa0d7783659aad4e8a324de11c
test -s "$secrets" || (umask 077; echo "VOICE_STUDIO_TOKEN=$(openssl rand -hex 32)" >"$secrets")
echo "voice studio ready in $dir"
