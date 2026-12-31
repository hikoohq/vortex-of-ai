#!/bin/sh
set -eu

app_name='Hikoo'
app_exec='Hikoo'
bundle_id='com.hikoohq.desktop'
app_slug='hikoo'
register_protocol='1'

desktop_id=${bundle_id}.desktop
scheme=x-scheme-handler/hikoo
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
config_home=${XDG_CONFIG_HOME:-$HOME/.config}
case "$data_home" in /*) ;; *) data_home=$HOME/.local/share ;; esac
case "$config_home" in /*) ;; *) config_home=$HOME/.config ;; esac
family_dir=$data_home/hikoo
install_dir=$family_dir/$app_slug
applications=$data_home/applications
icons_dir=$data_home/icons/hicolor/512x512/apps
icon_file=$icons_dir/${bundle_id}.png
desktop_file=$applications/$desktop_id
binary=$install_dir/app/$app_exec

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

verify_target_paths() {
    if [ -L "$family_dir" ] || [ -L "$install_dir" ] || [ -L "$install_dir/app" ]; then
        printf 'Refusing symbolic link path under %s.\n' "$family_dir" >&2
        exit 1
    fi
    if [ -d "$family_dir" ]; then
        real_data=$(CDPATH= cd -- "$data_home" && pwd -P)
        real_family=$(CDPATH= cd -- "$family_dir" && pwd -P)
        if [ "$real_family" != "$real_data/hikoo" ]; then
            printf 'Refusing redirected family directory: %s\n' "$family_dir" >&2
            exit 1
        fi
        if [ -d "$install_dir" ]; then
            real_install=$(CDPATH= cd -- "$install_dir" && pwd -P)
            if [ "$real_install" != "$real_family/$app_slug" ]; then
                printf 'Refusing redirected %s install directory: %s\n' "$app_name" "$install_dir" >&2
                exit 1
            fi
        fi
    fi
}

refresh_desktop_database() {
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$applications"
    fi
}

refresh_icon_cache() {
    if command -v gtk-update-icon-cache >/dev/null 2>&1 && [ -d "$data_home/icons/hicolor" ]; then
        gtk-update-icon-cache -f -t "$data_home/icons/hicolor" >/dev/null 2>&1 || true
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

escape_unit_arg() {
    printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g' -e 's/\$/$$/g'
}

migrate_user_services() {
    units=$config_home/systemd/user
    entry=resources/app.asar.unpacked/node_modules/@hikoo-core/ai-throne-runtime/dist/service-entry.mjs
    old="ExecStart=\"$(escape_unit_arg "$legacy_dir/app/$app_exec")\" \"$(escape_unit_arg "$legacy_dir/app/$entry")\" "
    new="ExecStart=\"$(escape_unit_arg "$binary")\" \"$(escape_unit_arg "$install_dir/app/$entry")\" "
    changed=0
    failed=0
    for unit in "$units"/com.hikoohq.throne.*.service; do
        [ -f "$unit" ] && [ ! -L "$unit" ] || continue
        start=$(grep '^ExecStart=' "$unit" || true)
        case "$start" in
            "$old"'"--throne-service" "--hikoo-home" '*) ;;
            *) continue ;;
        esac
        # Same-directory replacement leaves default.target.wants links and disabled units intact.
        replacement=
        if [ -f "$install_dir/app/$entry" ] && replacement=$(mktemp "$unit.XXXXXX") &&
            OLD="$old" NEW="$new" awk '
                index($0, ENVIRON["OLD"]) == 1 { $0 = ENVIRON["NEW"] substr($0, length(ENVIRON["OLD"]) + 1) }
                { print }
            ' "$unit" > "$replacement" && mv -f "$replacement" "$unit"; then
            changed=1
        else
            if [ -n "$replacement" ]; then rm -f "$replacement"; fi
            printf 'Could not update %s. Keeping the previous installation.\n' "$unit" >&2
            failed=1
        fi
    done
    if [ "$changed" = 1 ]; then systemctl --user daemon-reload >/dev/null 2>&1 || true; fi
    [ "$failed" = 0 ]
}

remove_user_services() {
    units=$config_home/systemd/user
    escaped=$(escape_unit_arg "$binary")
    bare=1
    case "$binary" in *[!a-zA-Z0-9_./-]*) bare=0 ;; esac
    changed=0
    for unit in "$units"/com.hikoohq.throne.*.service; do
        [ -f "$unit" ] && [ ! -L "$unit" ] || continue
        owned=0
        while IFS= read -r line || [ -n "$line" ]; do
            case "$line" in
                "ExecStart=\"$escaped\""|"ExecStart=\"$escaped\" "*)
                    owned=1
                    break
                    ;;
                "ExecStart=$binary"|"ExecStart=$binary "*)
                    if [ "$bare" = 1 ]; then owned=1; break; fi
                    ;;
            esac
        done < "$unit"
        [ "$owned" = 1 ] || continue
        name=${unit##*/}
        systemctl --user disable --now "$name" >/dev/null 2>&1 || true
        rm -f "$unit"
        link=$units/default.target.wants/$name
        if [ ! -L "$units/default.target.wants" ] && [ -L "$link" ]; then
            case "$(readlink "$link")" in "$unit"|"../$name") rm -f "$link" ;; esac
        fi
        changed=1
    done
    if [ "$changed" = 1 ]; then systemctl --user daemon-reload >/dev/null 2>&1 || true; fi
}

stop_installed_processes() {
    [ -d /proc/self ] && [ ! -L "$binary" ] || return 0
    executable=$binary
    if [ -d "$install_dir/app" ]; then
        executable=$(CDPATH= cd -- "$install_dir/app" && printf '%s/%s' "$(pwd -P)" "$app_exec")
    fi
    pending=
    for file in /proc/[0-9]*/exe; do
        case "$(readlink "$file" 2>/dev/null)" in "$executable"|"$executable (deleted)") ;; *) continue ;; esac
        pid=${file#/proc/}
        pid=${pid%/exe}
        kill -TERM "$pid" 2>/dev/null || true
        pending="$pending $pid"
    done
    tries=0
    while [ -n "$pending" ] && [ "$tries" -lt 50 ]; do
        still_running=
        for pid in $pending; do
            case "$(readlink "/proc/$pid/exe" 2>/dev/null)" in
                "$executable"|"$executable (deleted)") still_running="$still_running $pid" ;;
            esac
        done
        pending=$still_running
        [ -n "$pending" ] || break
        sleep 0.1
        tries=$((tries + 1))
    done
    if [ -n "$pending" ]; then
        printf 'Could not stop the running %s installation. Quit the app and background service, then retry.\n' "$app_name" >&2
        return 1
    fi
}

if [ "${1:-}" = "--uninstall" ] && [ "$#" -eq 1 ]; then
    verify_target_paths
    remove_user_services
    stop_installed_processes
    owns_desktop=1
    if [ -f "$desktop_file" ] && ! grep -Fxq "Exec=$desktop_exec" "$desktop_file"; then
        owns_desktop=0
    fi
    if [ "$owns_desktop" = 1 ]; then
        rm -f "$desktop_file" "$icon_file"
        if [ "$register_protocol" = 1 ]; then remove_associations; fi
        if [ -d "$applications" ]; then refresh_desktop_database; fi
        refresh_icon_cache
    fi
    rm -rf "$install_dir/app"
    rm -f "$install_dir/install.sh"
    rmdir "$install_dir" 2>/dev/null || true
    rmdir "$family_dir" 2>/dev/null || true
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

verify_target_paths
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
has_icon=0
if [ -f "$source_dir/icon.png" ]; then
    cp "$source_dir/icon.png" "$stage/icon.png"
    has_icon=1
fi
{
    cat <<EOF
[Desktop Entry]
Type=Application
Name=$app_name
Exec=$desktop_exec
Terminal=false
EOF
    if [ "$has_icon" = 1 ]; then printf 'Icon=%s\n' "$bundle_id"; fi
    if [ "$register_protocol" = 1 ]; then printf 'MimeType=%s;\n' "$scheme"; fi
} > "$stage/$desktop_id"

if [ -d "$install_dir/app" ]; then mv "$install_dir/app" "$stage/previous"; fi
mv "$stage/app" "$install_dir/app"
mv -f "$stage/install.sh" "$install_dir/install.sh"
if [ "$has_icon" = 1 ]; then
    mkdir -p "$icons_dir"
    mv -f "$stage/icon.png" "$icon_file"
fi
mv -f "$stage/$desktop_id" "$desktop_file"
refresh_desktop_database
refresh_icon_cache
if [ "$register_protocol" = 1 ] && command -v xdg-mime >/dev/null 2>&1; then
    xdg-mime default "$desktop_id" "$scheme"
fi

# Clean up verified legacy flat install ($data_home/$bundle_id) after new install succeeds.
legacy_dir=$data_home/$bundle_id
if [ "$legacy_dir" != "$install_dir" ] && [ ! -L "$legacy_dir" ] && [ -d "$legacy_dir" ] \
    && [ ! -L "$legacy_dir/app" ] && [ -x "$legacy_dir/app/$app_exec" ] && [ -f "$legacy_dir/install.sh" ] \
    && migrate_user_services; then
    rm -rf "$legacy_dir/app"
    rm -f "$legacy_dir/install.sh"
    rmdir "$legacy_dir" 2>/dev/null || true
fi
printf 'Installed %s at %s\n' "$app_name" "$binary"
