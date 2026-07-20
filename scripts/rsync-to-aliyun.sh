#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
用法：
  scripts/rsync-to-aliyun.sh [--dry-run] [--delete] [--include-config] [user@]host

也可以通过环境变量配置：
  ALIYUN_SSH_TARGET   SSH 目标，例如 root@203.0.113.10
  ALIYUN_SSH_PORT     SSH 端口，默认 22
  ALIYUN_REMOTE_DIR   远端目录，默认 /data/cloud-agent-remote

选项：
  --dry-run           只预览将要同步的文件
  --delete            删除远端存在、但本地已不存在的源码文件
  --include-config    同步 config.json，会覆盖服务器上的对应文件
  -h, --help          显示帮助

服务器上的 .env、data/ 和构建产物不会被同步或删除。config.json 默认也受保护，除非显式使用 --include-config。
EOF
}

dry_run=false
delete_remote=false
include_config=false
target="${ALIYUN_SSH_TARGET:-}"
ssh_port="${ALIYUN_SSH_PORT:-22}"
remote_dir="${ALIYUN_REMOTE_DIR:-/data/cloud-agent-remote}"

while (($# > 0)); do
  case "$1" in
    --dry-run)
      dry_run=true
      ;;
    --delete)
      delete_remote=true
      ;;
    --include-config)
      include_config=true
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      echo "未知选项：$1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -n "$target" ]]; then
        echo "只能指定一个 SSH 目标" >&2
        exit 2
      fi
      target="$1"
      ;;
  esac
  shift
done

if [[ -z "$target" ]]; then
  echo "缺少 SSH 目标。请传入 root@服务器地址，或设置 ALIYUN_SSH_TARGET。" >&2
  usage >&2
  exit 2
fi
if [[ "$target" == -* || "$target" == *[[:space:]]* ]]; then
  echo "SSH 目标格式无效：$target" >&2
  exit 2
fi
if [[ ! "$ssh_port" =~ ^[0-9]+$ ]] || ((ssh_port < 1 || ssh_port > 65535)); then
  echo "SSH 端口无效：$ssh_port" >&2
  exit 2
fi
if [[ ! "$remote_dir" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "远端目录必须是只包含字母、数字、点、下划线、横线和斜线的绝对路径。" >&2
  exit 2
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

exclude_args=(
  '--exclude=/.git/'
  '--exclude=/.DS_Store'
  '--exclude=/.env'
  '--exclude=/data/'
  '--exclude=/bin/'
  '--exclude=/server/server'
  '--exclude=/server/node_modules/'
  '--exclude=/server/dist/'
  '--exclude=/server/*.tsbuildinfo'
  '--exclude=/web/node_modules/'
  '--exclude=/web/dist/'
  '--exclude=/web/android/'
  '--exclude=/web/*.js'
  '--exclude=/web/*.d.ts'
  '--exclude=/web/*.tsbuildinfo'
  '--exclude=*.apk'
  '--exclude=*.aab'
)

if [[ "$include_config" == false ]]; then
  exclude_args+=('--exclude=/config.json')
fi

rsync_args=(-azv --progress)
if [[ "$dry_run" == true ]]; then
  rsync_args+=(--dry-run)
fi
if [[ "$delete_remote" == true ]]; then
  rsync_args+=(--delete)
fi

ssh_command="ssh -p $ssh_port"

echo "同步 $repo_root/ → $target:$remote_dir/"
if [[ "$dry_run" == true ]]; then
  echo "当前为预览模式，不会修改服务器。"
fi

ssh -p "$ssh_port" "$target" "mkdir -p -- $remote_dir"
rsync "${rsync_args[@]}" "${exclude_args[@]}" -e "$ssh_command" "$repo_root/" "$target:$remote_dir/"

echo "同步完成。"
