#include "config.h"
#include "toml.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>

/* Logging tag */
#define LOG_TAG "KeyMagicConfig"

/**
 * Load configuration from TOML file using tomlc99
 */
KeyMagicConfig*
keymagic_config_load(const gchar* config_path)
{
    g_return_val_if_fail(config_path != NULL, NULL);
    
    if (!g_file_test(config_path, G_FILE_TEST_EXISTS)) {
        g_debug("%s: Config file does not exist: %s", LOG_TAG, config_path);
        return NULL;
    }
    
    /* Open and parse TOML file */
    FILE* fp = fopen(config_path, "r");
    if (!fp) {
        g_warning("%s: Cannot open config file: %s", LOG_TAG, config_path);
        return NULL;
    }
    
    char errbuf[256];
    toml_table_t* conf = toml_parse_file(fp, errbuf, sizeof(errbuf));
    fclose(fp);
    
    if (!conf) {
        g_warning("%s: Cannot parse config file %s: %s", LOG_TAG, config_path, errbuf);
        return NULL;
    }
    
    KeyMagicConfig* config = g_new0(KeyMagicConfig, 1);
    
    /* Set default values */
    config->start_with_system = FALSE;
    config->check_for_updates = TRUE;
    config->last_update_check = NULL;
    config->next_keyboard_hotkey = NULL;
    config->show_switch_notice = TRUE;
    config->previous_keyboard_hotkey = NULL;
    config->last_scanned_version = NULL;
    config->update_remind_after = NULL;
    config->active_keyboard = NULL;
    config->last_used = NULL;
    config->installed_keyboards = NULL;
    config->composition_mode_hosts = NULL;
    config->direct_mode_hosts = NULL;
    
    /* Parse [general] section */
    toml_table_t* general = toml_table_in(conf, "general");
    if (general) {
        toml_datum_t datum;
        
        datum = toml_bool_in(general, "start_with_system");
        if (datum.ok) {
            config->start_with_system = datum.u.b ? TRUE : FALSE;
        }
        
        datum = toml_bool_in(general, "check_for_updates");
        if (datum.ok) {
            config->check_for_updates = datum.u.b ? TRUE : FALSE;
        }
        
        datum = toml_string_in(general, "last_update_check");
        if (datum.ok) {
            config->last_update_check = g_strdup(datum.u.s);
            free(datum.u.s);
        }
        
        datum = toml_string_in(general, "last_scanned_version");
        if (datum.ok) {
            config->last_scanned_version = g_strdup(datum.u.s);
            free(datum.u.s);
        }
        
        datum = toml_string_in(general, "update_remind_after");
        if (datum.ok) {
            config->update_remind_after = g_strdup(datum.u.s);
            free(datum.u.s);
        }

        datum = toml_bool_in(general, "show_switch_notice");
        if (datum.ok) {
            config->show_switch_notice = datum.u.b ? TRUE : FALSE;
        }

        datum = toml_string_in(general, "next_keyboard_hotkey");
        if (datum.ok) {
            config->next_keyboard_hotkey = g_strdup(datum.u.s);
            free(datum.u.s);
        }

        datum = toml_string_in(general, "previous_keyboard_hotkey");
        if (datum.ok) {
            config->previous_keyboard_hotkey = g_strdup(datum.u.s);
            free(datum.u.s);
        }
    }
    
    /* Parse [keyboards] section */
    toml_table_t* keyboards = toml_table_in(conf, "keyboards");
    if (keyboards) {
        toml_datum_t datum;
        
        datum = toml_string_in(keyboards, "active");
        if (datum.ok) {
            config->active_keyboard = g_strdup(datum.u.s);
            free(datum.u.s);
        }
        
        /* Parse last_used array */
        toml_array_t* last_used = toml_array_in(keyboards, "last_used");
        if (last_used) {
            int n = toml_array_nelem(last_used);
            config->last_used = g_new0(gchar*, n + 1);
            
            for (int i = 0; i < n; i++) {
                datum = toml_string_at(last_used, i);
                if (datum.ok) {
                    config->last_used[i] = g_strdup(datum.u.s);
                    free(datum.u.s);
                }
            }
        }
        
        /* Parse installed array */
        toml_array_t* installed = toml_array_in(keyboards, "installed");
        if (installed) {
            int n = toml_array_nelem(installed);
            
            for (int i = 0; i < n; i++) {
                toml_table_t* kb_table = toml_table_at(installed, i);
                if (kb_table) {
                    InstalledKeyboard* kb = g_new0(InstalledKeyboard, 1);

                    /* Default to enabled if the field is missing (backward-compat) */
                    kb->enabled = TRUE;

                    /* Parse keyboard fields */
                    datum = toml_string_in(kb_table, "id");
                    if (datum.ok) {
                        kb->id = g_strdup(datum.u.s);
                        free(datum.u.s);
                    }
                    
                    datum = toml_string_in(kb_table, "name");
                    if (datum.ok) {
                        kb->name = g_strdup(datum.u.s);
                        free(datum.u.s);
                    }
                    
                    datum = toml_string_in(kb_table, "filename");
                    if (datum.ok) {
                        kb->filename = g_strdup(datum.u.s);
                        free(datum.u.s);
                    }
                    
                    datum = toml_string_in(kb_table, "hotkey");
                    if (datum.ok) {
                        kb->hotkey = g_strdup(datum.u.s);
                        free(datum.u.s);
                    }
                    /* Note: kb->hotkey will be:
                     * - NULL if not present in TOML (use default from KM2)
                     * - Empty string "" if explicitly set to empty (hotkey disabled)
                     * - Non-empty string if hotkey is set
                     */
                    
                    datum = toml_string_in(kb_table, "hash");
                    if (datum.ok) {
                        kb->hash = g_strdup(datum.u.s);
                        free(datum.u.s);
                    }

                    /* Parse enabled flag (defaults to TRUE for backward-compat) */
                    datum = toml_bool_in(kb_table, "enabled");
                    if (datum.ok) {
                        kb->enabled = datum.u.b ? TRUE : FALSE;
                    }

                    /* Add to list if we have at least an ID */
                    if (kb->id) {
                        config->installed_keyboards = g_list_append(config->installed_keyboards, kb);
                        g_debug("%s: Loaded installed keyboard: %s (%s)", LOG_TAG, 
                                kb->id, kb->name ? kb->name : "unnamed");
                    } else {
                        keymagic_config_free_keyboard(kb);
                    }
                }
            }
        }
    }
    
    /* Parse [composition_mode] section */
    toml_table_t* comp_mode = toml_table_in(conf, "composition_mode");
    if (comp_mode) {
        toml_array_t* enabled_hosts = toml_array_in(comp_mode, "enabled_hosts");
        if (enabled_hosts) {
            int n = toml_array_nelem(enabled_hosts);
            config->composition_mode_hosts = g_new0(gchar*, n + 1);
            
            for (int i = 0; i < n; i++) {
                toml_datum_t datum = toml_string_at(enabled_hosts, i);
                if (datum.ok) {
                    config->composition_mode_hosts[i] = g_strdup(datum.u.s);
                    free(datum.u.s);
                }
            }
        }
    }
    
    /* Parse [direct_mode] section */
    toml_table_t* direct_mode = toml_table_in(conf, "direct_mode");
    if (direct_mode) {
        toml_array_t* enabled_hosts = toml_array_in(direct_mode, "enabled_hosts");
        if (enabled_hosts) {
            int n = toml_array_nelem(enabled_hosts);
            config->direct_mode_hosts = g_new0(gchar*, n + 1);
            
            for (int i = 0; i < n; i++) {
                toml_datum_t datum = toml_string_at(enabled_hosts, i);
                if (datum.ok) {
                    config->direct_mode_hosts[i] = g_strdup(datum.u.s);
                    free(datum.u.s);
                }
            }
        }
    }
    
    toml_free(conf);
    
    g_debug("%s: Successfully loaded config from: %s", LOG_TAG, config_path);
    g_debug("%s: Active keyboard: %s", LOG_TAG, 
            config->active_keyboard ? config->active_keyboard : "(none)");
    
    return config;
}

/**
 * Free an InstalledKeyboard structure
 */
void
keymagic_config_free_keyboard(InstalledKeyboard* keyboard)
{
    if (!keyboard) {
        return;
    }
    
    g_free(keyboard->id);
    g_free(keyboard->name);
    g_free(keyboard->filename);
    g_free(keyboard->hotkey);
    g_free(keyboard->hash);
    g_free(keyboard);
}

/**
 * Free configuration structure
 */
void
keymagic_config_free(KeyMagicConfig* config)
{
    if (!config) {
        return;
    }
    
    g_free(config->last_update_check);
    g_free(config->next_keyboard_hotkey);
    g_free(config->previous_keyboard_hotkey);
    g_free(config->last_scanned_version);
    g_free(config->update_remind_after);
    g_free(config->active_keyboard);
    g_strfreev(config->last_used);
    g_strfreev(config->composition_mode_hosts);
    g_strfreev(config->direct_mode_hosts);
    
    /* Free installed keyboards list */
    if (config->installed_keyboards) {
        g_list_free_full(config->installed_keyboards, (GDestroyNotify)keymagic_config_free_keyboard);
    }
    
    g_free(config);
}

/**
 * Get default configuration path
 */
gchar*
keymagic_config_get_default_path(void)
{
    const gchar* config_dir = g_get_user_config_dir();
    if (!config_dir) {
        g_warning("%s: Failed to get user config directory", LOG_TAG);
        return NULL;
    }
    
    return g_build_filename(config_dir, "keymagic3", "config.toml", NULL);
}

/**
 * Get keyboards directory path
 */
gchar*
keymagic_config_get_keyboards_dir(void)
{
    const gchar* data_dir = g_get_user_data_dir();
    if (!data_dir) {
        g_warning("%s: Failed to get user data directory", LOG_TAG);
        return NULL;
    }
    
    return g_build_filename(data_dir, "keymagic3", "keyboards", NULL);
}

/**
 * Find keyboard file by ID or filename
 */
gchar*
keymagic_config_find_keyboard_file(const gchar* keyboard_id)
{
    g_return_val_if_fail(keyboard_id != NULL, NULL);
    
    /* First check if we have this keyboard in config with a filename */
    gchar* config_path = keymagic_config_get_default_path();
    if (config_path && g_file_test(config_path, G_FILE_TEST_EXISTS)) {
        KeyMagicConfig* config = keymagic_config_load(config_path);
        if (config) {
            InstalledKeyboard* kb_info = keymagic_config_get_keyboard_info(config, keyboard_id);
            if (kb_info && kb_info->filename) {
                gchar* keyboards_dir = keymagic_config_get_keyboards_dir();
                if (keyboards_dir) {
                    gchar* filepath = g_build_filename(keyboards_dir, kb_info->filename, NULL);
                    g_free(keyboards_dir);
                    
                    if (g_file_test(filepath, G_FILE_TEST_EXISTS)) {
                        keymagic_config_free(config);
                        g_free(config_path);
                        g_debug("%s: Found keyboard file from config for ID '%s': %s", 
                                LOG_TAG, keyboard_id, filepath);
                        return filepath;
                    }
                    g_free(filepath);
                }
            }
            keymagic_config_free(config);
        }
        g_free(config_path);
    }
    
    /* Fallback to directory scan */
    gchar* keyboards_dir = keymagic_config_get_keyboards_dir();
    if (!keyboards_dir) {
        return NULL;
    }
    
    /* Try direct match first: keyboard_id.km2 */
    gchar* filename = g_strdup_printf("%s.km2", keyboard_id);
    gchar* filepath = g_build_filename(keyboards_dir, filename, NULL);
    g_free(filename);
    
    if (g_file_test(filepath, G_FILE_TEST_EXISTS)) {
        g_free(keyboards_dir);
        return filepath;
    }
    g_free(filepath);
    
    /* Search through all .km2 files in directory */
    GDir* dir = g_dir_open(keyboards_dir, 0, NULL);
    if (!dir) {
        g_free(keyboards_dir);
        return NULL;
    }
    
    const gchar* entry;
    gchar* found_path = NULL;
    
    while ((entry = g_dir_read_name(dir)) != NULL) {
        if (g_str_has_suffix(entry, ".km2")) {
            /* Check if filename (without extension) matches keyboard_id */
            gchar* basename = g_strndup(entry, strlen(entry) - 4);  /* Remove .km2 */
            if (g_strcmp0(basename, keyboard_id) == 0) {
                found_path = g_build_filename(keyboards_dir, entry, NULL);
                g_free(basename);
                break;
            }
            g_free(basename);
        }
    }
    
    g_dir_close(dir);
    g_free(keyboards_dir);
    
    if (found_path) {
        g_debug("%s: Found keyboard file for ID '%s': %s", LOG_TAG, keyboard_id, found_path);
    } else {
        g_debug("%s: No keyboard file found for ID: %s", LOG_TAG, keyboard_id);
    }
    
    return found_path;
}

/**
 * Get installed keyboard info by ID
 */
InstalledKeyboard*
keymagic_config_get_keyboard_info(KeyMagicConfig* config, const gchar* keyboard_id)
{
    g_return_val_if_fail(config != NULL, NULL);
    g_return_val_if_fail(keyboard_id != NULL, NULL);
    
    GList* iter;
    for (iter = config->installed_keyboards; iter != NULL; iter = iter->next) {
        InstalledKeyboard* kb = (InstalledKeyboard*)iter->data;
        if (kb && kb->id && g_strcmp0(kb->id, keyboard_id) == 0) {
            return kb;
        }
    }
    
    return NULL;
}

/**
 * Save configuration to TOML file
 */
gboolean
keymagic_config_save(const gchar* config_path, const KeyMagicConfig* config)
{
    g_return_val_if_fail(config_path != NULL, FALSE);
    g_return_val_if_fail(config != NULL, FALSE);
    
    /* Build TOML string */
    GString* toml_str = g_string_new("");
    
    /* General section */
    g_string_append(toml_str, "[general]\n");
    g_string_append_printf(toml_str, "start_with_system = %s\n", 
                          config->start_with_system ? "true" : "false");
    g_string_append_printf(toml_str, "check_for_updates = %s\n", 
                          config->check_for_updates ? "true" : "false");
    if (config->last_update_check) {
        g_string_append_printf(toml_str, "last_update_check = \"%s\"\n", 
                              config->last_update_check);
    }
    if (config->last_scanned_version) {
        g_string_append_printf(toml_str, "last_scanned_version = \"%s\"\n", 
                              config->last_scanned_version);
    }
    if (config->update_remind_after) {
        g_string_append_printf(toml_str, "update_remind_after = \"%s\"\n", 
                              config->update_remind_after);
    }
    g_string_append_printf(toml_str, "show_switch_notice = %s\n",
                          config->show_switch_notice ? "true" : "false");
    if (config->next_keyboard_hotkey && *config->next_keyboard_hotkey) {
        g_string_append_printf(toml_str, "next_keyboard_hotkey = \"%s\"\n",
                              config->next_keyboard_hotkey);
    }
    if (config->previous_keyboard_hotkey && *config->previous_keyboard_hotkey) {
        g_string_append_printf(toml_str, "previous_keyboard_hotkey = \"%s\"\n",
                              config->previous_keyboard_hotkey);
    }
    g_string_append(toml_str, "\n");
    
    /* Keyboards section */
    g_string_append(toml_str, "[keyboards]\n");
    
    /* Write active keyboard */
    if (config->active_keyboard) {
        g_string_append_printf(toml_str, "active = \"%s\"\n", config->active_keyboard);
    }
    
    /* Add last_used array (write empty array if not present) */
    g_string_append(toml_str, "last_used = [");
    if (config->last_used && config->last_used[0]) {
        for (gint i = 0; config->last_used[i] != NULL; i++) {
            if (i > 0) g_string_append(toml_str, ", ");
            g_string_append_printf(toml_str, "\"%s\"", config->last_used[i]);
        }
    }
    g_string_append(toml_str, "]\n");
    
    /* Add installed keyboards array */
    if (config->installed_keyboards) {
        g_string_append(toml_str, "\n");
        GList* iter;
        for (iter = config->installed_keyboards; iter != NULL; iter = iter->next) {
            InstalledKeyboard* kb = (InstalledKeyboard*)iter->data;
            if (!kb || !kb->id) continue;
            
            g_string_append(toml_str, "[[keyboards.installed]]\n");
            g_string_append_printf(toml_str, "id = \"%s\"\n", kb->id);
            if (kb->name) 
                g_string_append_printf(toml_str, "name = \"%s\"\n", kb->name);
            if (kb->filename) 
                g_string_append_printf(toml_str, "filename = \"%s\"\n", kb->filename);
            if (kb->hash)
                g_string_append_printf(toml_str, "hash = \"%s\"\n", kb->hash);
            if (kb->hotkey)
                g_string_append_printf(toml_str, "hotkey = \"%s\"\n", kb->hotkey);
            g_string_append_printf(toml_str, "enabled = %s\n", kb->enabled ? "true" : "false");
            g_string_append(toml_str, "\n");
        }
    }
    
    /* Add composition_mode section */
    g_string_append(toml_str, "[composition_mode]\n");
    g_string_append(toml_str, "enabled_hosts = [");
    if (config->composition_mode_hosts && config->composition_mode_hosts[0]) {
        for (gint i = 0; config->composition_mode_hosts[i] != NULL; i++) {
            if (i > 0) g_string_append(toml_str, ", ");
            g_string_append_printf(toml_str, "\"%s\"", config->composition_mode_hosts[i]);
        }
    }
    g_string_append(toml_str, "]\n\n");
    
    /* Add direct_mode section */
    g_string_append(toml_str, "[direct_mode]\n");
    g_string_append(toml_str, "enabled_hosts = [");
    if (config->direct_mode_hosts && config->direct_mode_hosts[0]) {
        for (gint i = 0; config->direct_mode_hosts[i] != NULL; i++) {
            if (i > 0) g_string_append(toml_str, ", ");
            g_string_append_printf(toml_str, "\"%s\"", config->direct_mode_hosts[i]);
        }
    }
    g_string_append(toml_str, "]\n");
    
    /* Write to file */
    GError* error = NULL;
    gboolean success = g_file_set_contents(config_path, toml_str->str, -1, &error);
    
    if (!success) {
        g_warning("%s: Failed to write config file: %s", LOG_TAG, 
                  error ? error->message : "Unknown error");
        if (error) g_error_free(error);
    } else {
        g_debug("%s: Successfully saved config to: %s", LOG_TAG, config_path);
    }
    
    g_string_free(toml_str, TRUE);
    
    return success;
}

