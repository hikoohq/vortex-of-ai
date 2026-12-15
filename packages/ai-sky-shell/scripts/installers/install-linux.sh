#!/bin/sh
set -eu

app_name='Hikoo'
app_exec='Hikoo'
bundle_id='com.hikoohq.desktop'
register_protocol='1'

desktop_id=${bundle_id}.desktop
scheme=x-scheme-handler/hikoo
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
config_home=${XDG_CONFIG_HOME:-$HOME/.config}
case "$data_home" in /*) ;; *) data_home=$HOME/.local/share ;; esac
case "$config_home" in /*) ;; *) config_home=$HOME/.config ;; esac
install_dir=$data_home/$bundle_id
applications=$data_home/applications
desktop_file=$applications/$desktop_id
binary=$install_dir/app/$app_exec

refresh_desktop_database() {
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$applications"
    fi
}

remove_associations() {
    for list in "$config_home/mimeapps.list" "$config_home"/*-mimeapps.list \
        "$applications/mimeapps.list" "$applications"/*-mimeapps.list "$applications/defaults.list"; do
        [ -f "$list" ] || continue
        replacement=$(mktemp "$list.hikoo.XXXXXX")
        cp -p "$list" "$replacement"
        awk -v scheme="$scheme" -v desktop_id="$desktop_id" '
            index($0, scheme "=") == 1 {
                count = split(substr($0, length(scheme) + 2), apps, ";")
                remaining = ""
                removed = 0
                for (i = 1; i <= count; i++) {
                    if (apps[i] == desktop_id) removed = 1
                    else if (apps[i] != "") remaining = remaining apps[i] ";"
                }
                if (removed) {
                    if (remaining != "") print scheme "=" remaining
                    next
                }
            }
            { print }
        ' "$list" > "$replacement"
        if cmp -s "$replacement" "$list"; then
            rm -f "$replacement"
        else
            mv -f "$replacement" "$list"
        fi
    done
}

if [ "${1:-}" = "--uninstall" ] && [ "$#" -eq 1 ]; then
    rm -f "$desktop_file"
    if [ "$register_protocol" = 1 ]; then remove_associations; fi
    if [ -d "$applications" ]; then refresh_desktop_database; fi
    rm -rf "$install_dir/app"
    rm -f "$install_dir/install.sh"
    rmdir "$install_dir" 2>/dev/null || true
    exit 0
fi
if [ "$#" -ne 0 ]; then
    printf 'Usage: sh %s [--uninstall]\n' "$0" >&2
    exit 2
fi

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
if [ ! -x "$source_dir/app/$app_exec" ] || [ "$source_dir" = "$install_dir" ]; then
    printf 'Run install.sh from the extracted %s installer archive.\n' "$app_name" >&2
    exit 1
fi
case "$binary" in
    *'='*|*'
'*) printf '%s install path contains an unsupported desktop entry character.\n' "$app_name" >&2; exit 1 ;;
esac

mkdir -p "$install_dir" "$applications"
stage=$(mktemp -d "$install_dir/.install.XXXXXX")
cleanup() {
    if [ -d "$stage/previous" ] && [ ! -e "$install_dir/app" ]; then
        mv "$stage/previous" "$install_dir/app"
    fi
    rm -rf "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

cp -Rp "$source_dir/app" "$stage/app"
cp "$source_dir/install.sh" "$stage/install.sh"
# xdg-utils 1.1 splits Exec without interpreting quotes. Common paths can
# run directly. For other paths the desktop entry reader handles the quoting.
case "$binary" in
    *[!a-zA-Z0-9_./-]*)
        exec_path=$(printf '%s' "$binary" | sed -e 's/\\/\\\\\\\\/g' -e 's/["`$]/\\\\&/g' -e 's/%/%%/g')
        desktop_exec="/usr/bin/env \"$exec_path\""
        ;;
    *) desktop_exec=$binary ;;
esac
if [ "$register_protocol" = 1 ]; then desktop_exec="$desktop_exec %u"; fi
{
    cat <<EOF
[Desktop Entry]
Type=Application
Name=$app_name
Exec=$desktop_exec
Terminal=false
EOF
    if [ "$register_protocol" = 1 ]; then printf 'MimeType=%s;\n' "$scheme"; fi
} > "$stage/$desktop_id"

if [ -d "$install_dir/app" ]; then mv "$install_dir/app" "$stage/previous"; fi
mv "$stage/app" "$install_dir/app"
mv -f "$stage/install.sh" "$install_dir/install.sh"
mv -f "$stage/$desktop_id" "$desktop_file"
refresh_desktop_database
if [ "$register_protocol" = 1 ] && command -v xdg-mime >/dev/null 2>&1; then
    xdg-mime default "$desktop_id" "$scheme"
fi
printf 'Installed %s at %s\n' "$app_name" "$binary"
