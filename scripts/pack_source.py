"""按 Git 跟踪清单打包工作区源码，保留本地修改。"""

import subprocess
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    if not (ROOT / ".git").exists():
        raise SystemExit("请在原 Git 仓库中运行打包脚本。")

    # 只使用 Git 提供的路径，读取磁盘上的最新内容。打包工具自身也随包交付。
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--cached"], cwd=ROOT)
    names = set(tracked.decode("utf-8").rstrip("\0").split("\0"))
    names.update({"pack-source.bat", "scripts/pack_source.py"})
    ignored = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--ignored", "--exclude-standard"], cwd=ROOT
    )
    if ignored:
        raise SystemExit(
            "发现已被 Git 跟踪的忽略文件，请先用 git ls-files -ci --exclude-standard 核对。"
        )

    target = ROOT / "outputs" / "ImageGenWeb-source.zip"
    target.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as staging:
        archive = Path(staging) / target.name
        with ZipFile(archive, "w", ZIP_DEFLATED) as package:
            for name in sorted(names):
                source = ROOT / name
                if not source.is_file() or source.resolve() != source:
                    raise SystemExit(f"源码文件缺失或路径为链接，已停止打包：{name}")
                package.write(source, name)
        archive.replace(target)
    print(f"源码包已生成，共 {len(names)} 个文件\n{target}")


if __name__ == "__main__":
    main()
