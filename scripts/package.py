# puts the built exe and python together in a folder and zips it
# usage: python scripts/package.py v0.1
import py_compile
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TARGET = REPO / "src-tauri" / "target"
OUT = TARGET / "package" / "StratBench"
PYTHON = Path(sys.base_prefix)

RUNTIME = ("python312.dll", "python3.dll", "vcruntime140.dll", "vcruntime140_1.dll")
SKIP_LIB = {"site-packages", "test", "tests", "idlelib", "tkinter", "turtledemo",
            "ensurepip", "lib2to3", "__pycache__"}
SKIP_DLLS = ("_test", "_ctypes_test", "xxlimited", "_tkinter", "tcl", "tk")

PTH = "python\\python312.zip\npython\\DLLs\npython\\site-packages\n"
PACKAGES_NOTE = """Extra Python packages for your strategies go here (Python 3.12).
pip install --target <this folder> --python-version 3.12 --only-binary=:all: numpy
"""


def copy_files():
    shutil.copy2(TARGET / "release" / "stratbench.exe", OUT / "StratBench.exe")
    shutil.copy2(REPO / "LICENSE", OUT / "LICENSE.txt")
    shutil.copy2(PYTHON / "LICENSE.txt", OUT / "python" / "LICENSE.txt")
    for name in RUNTIME:
        shutil.copy2(PYTHON / name, OUT / name)
    for file in (PYTHON / "DLLs").iterdir():
        if file.suffix in (".pyd", ".dll") and not file.name.startswith(SKIP_DLLS):
            shutil.copy2(file, OUT / "python" / "DLLs" / file.name)

    # tells python to only use the bundled files
    (OUT / "python312._pth").write_text(PTH)
    (OUT / "python" / "site-packages" / "README.txt").write_text(PACKAGES_NOTE)


def zip_standard_library():
    lib = PYTHON / "Lib"
    with tempfile.TemporaryDirectory() as folder, zipfile.ZipFile(
        OUT / "python" / "python312.zip", "w", zipfile.ZIP_DEFLATED
    ) as archive:
        compiled = Path(folder) / "module.pyc"
        for file in sorted(lib.rglob("*.py")):
            name = file.relative_to(lib)
            if SKIP_LIB & set(name.parts):
                continue
            py_compile.compile(
                str(file), str(compiled), dfile=f"Lib/{name.as_posix()}", doraise=True,
                invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH,
            )
            archive.write(compiled, name.with_suffix(".pyc").as_posix())


def main():
    if sys.version_info[:2] != (3, 12):
        sys.exit("python 3.12 is needed")
    if len(sys.argv) != 2:
        sys.exit("usage: python scripts/package.py v0.1")

    shutil.rmtree(OUT.parent, ignore_errors=True)
    (OUT / "python" / "DLLs").mkdir(parents=True)
    (OUT / "python" / "site-packages").mkdir()
    copy_files()
    zip_standard_library()

    name = OUT.parent / f"StratBench-{sys.argv[1]}-windows-x64"
    print(shutil.make_archive(str(name), "zip", OUT.parent, OUT.name))


main()
