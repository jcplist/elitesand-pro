#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Cross-compile the companion pure-C-ABI Windows x64 OBS plugin (elitesand-music-bridge.dll)
# from Linux using MinGW-w64 + system libobs headers (e.g. Ubuntu libobs-dev).
#
# Because elitesand-music-bridge uses ONLY libobs's stable C API (zero Qt6, zero C++ ABI across DLLs)
# and statically links libgcc/libstdc++/winpthreads, the resulting DLL imports ONLY:
#   KERNEL32.dll, msvcrt.dll, obs.dll
#
# Usage: build-music-plugin-mingw.sh <output-obs-plugin-root>
# Produces: <output-obs-plugin-root>/elitesand-music-bridge/{bin/64bit/elitesand-music-bridge.dll, data/locale/*.ini, LICENSE.txt}
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
bridge="$(cd "$here/.." && pwd)"
out_root="${1:?usage: build-music-plugin-mingw.sh <output-obs-plugin-root>}"
inc="${OBS_INCLUDE:-/usr/include/obs}"
name="elitesand-music-bridge"
ver="$(sed -n 's/.*"version": "\(.*\)".*/\1/p' "$bridge/plugin/buildspec.json" | tail -1)"
ver="${ver:-0.1.0}"

host_cxx="${CXX:-g++}"
host_cc="${CC:-gcc}"
win_cxx="x86_64-w64-mingw32-g++-posix"
win_cc="x86_64-w64-mingw32-gcc-posix"
dlltool="x86_64-w64-mingw32-dlltool"
strip_bin="x86_64-w64-mingw32-strip"
objdump_bin="x86_64-w64-mingw32-objdump"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 1. Generate plugin-support.c with PLUGIN_NAME = elitesand-music-bridge
sed -e "s/@CMAKE_PROJECT_NAME@/$name/g" -e "s/@CMAKE_PROJECT_VERSION@/$ver/g" \
  "$bridge/plugin/src/plugin-support.c.in" > "$work/plugin-support.c"

# 2. Build a Linux .so first against libobs-dev to discover exact pure-C obs.dll imports & obs_module_* exports
linux_flags=(-O2 -fPIC -DNDEBUG -isystem "$inc" -I"$bridge" -I"$bridge/plugin/src")
$host_cc "${linux_flags[@]}" -c "$work/plugin-support.c" -o "$work/linux-plugin-support.o"
linux_objs=("$work/linux-plugin-support.o")
for f in plugin/src/music-plugin-main.cpp plugin/src/music-bridge-source.cpp \
         transport/bridge_transport.cpp transport/shm_region_posix.cpp core/music_stream_reader.cpp; do
  o="$work/linux-$(basename "$f").o"
  $host_cxx -std=c++17 "${linux_flags[@]}" -Wall -Wextra -Wpedantic -Wshadow -c "$bridge/$f" -o "$o"
  linux_objs+=("$o")
done
$host_cxx -shared -o "$work/$name.so" "${linux_objs[@]}" -lobs -lrt -lpthread

# 3. Generate obs.dll import library (.def -> .dll.a) from exact C symbols imported by the plugin
{
  echo "LIBRARY obs.dll"
  echo "EXPORTS"
  nm -D --undefined-only "$work/$name.so" | awk '{print $2}' | grep -v '@' |
    grep -E '^(obs_|os_|blog|calldata_|signal_handler_|audio_output_|text_lookup_|bfree|bmalloc|bstrdup)' | sort -u
} > "$work/obs.def"
$dlltool -d "$work/obs.def" -l "$work/libobs.dll.a" -D obs.dll

# 4. Generate explicit DLL export table matching OBS module ABI (obs_module_*)
{
  echo "EXPORTS"
  nm -D --defined-only "$work/$name.so" | awk '{print $3}' | grep -E '^obs_(module_|current_module)' | sort -u
} > "$work/exports.def"

# 5. Cross-compile Windows x64 DLL with fully static GCC/C++/pthreads runtime
win_flags=(-O2 -DNDEBUG -D_WIN32_WINNT=0x0A00 -DNOMINMAX -isystem "$inc" -I"$bridge" -I"$bridge/plugin/src")
$win_cc "${win_flags[@]}" -c "$work/plugin-support.c" -o "$work/win-plugin-support.o"
win_objs=("$work/win-plugin-support.o")
for f in plugin/src/music-plugin-main.cpp plugin/src/music-bridge-source.cpp \
         transport/bridge_transport.cpp transport/shm_region_win32.cpp core/music_stream_reader.cpp; do
  o="$work/win-$(basename "$f").o"
  $win_cxx -std=c++17 "${win_flags[@]}" -Wall -Wextra -Wpedantic -Wshadow -c "$bridge/$f" -o "$o"
  win_objs+=("$o")
done

plugin_out="$out_root/$name"
rm -rf "$plugin_out"
mkdir -p "$plugin_out/bin/64bit" "$plugin_out/data/locale"

dll_path="$plugin_out/bin/64bit/$name.dll"
$win_cxx -shared -o "$dll_path" "${win_objs[@]}" "$work/exports.def" "$work/libobs.dll.a" \
  -static -static-libgcc -static-libstdc++ -Wl,--no-undefined
$strip_bin --strip-unneeded "$dll_path"

# 6. Verify DLL imports contain ONLY Windows system DLLs + obs.dll (no MinGW runtime DLLs, no Qt6)
imports="$($objdump_bin -p "$dll_path" | sed -n 's/^\s*DLL Name: //p' | sort -u)"
echo "Built $dll_path"
echo "Imports:"
echo "$imports"
while IFS= read -r imp; do
  [ -z "$imp" ] && continue
  case "${imp,,}" in
    kernel32.dll|msvcrt.dll|obs.dll|user32.dll|advapi32.dll|bcrypt.dll) ;;
    *)
      echo "ERROR: unexpected DLL dependency: $imp" >&2
      exit 1
      ;;
  esac
done <<< "$imports"

exports="$($objdump_bin -p "$dll_path" | sed -n '/\[Ordinal\/Name Pointer\] Table/,/^$/p')"
echo "Exports:"
echo "$exports"
for req in obs_module_load obs_module_unload obs_module_set_pointer obs_module_ver obs_module_set_locale; do
  if ! grep -q "$req" <<< "$exports"; then
    echo "ERROR: missing required OBS export: $req" >&2
    exit 1
  fi
done

# 7. Stage locale files and GPL license
cp "$bridge/plugin/data-music/locale/"*.ini "$plugin_out/data/locale/"
cp "$bridge/plugin/LICENSE" "$plugin_out/LICENSE.txt"
echo "Staged complete OBS plugin directory at: $plugin_out"
