import { DL, BBMM_README_UUID, BBMM_DRIFT_HELP_UUID, EXPORT_SKIP } from "./settings.js";
import { hlp_esc, hlp_timestampStr, hlp_saveJSONFile, hlp_pickLocalJSONFile, hlp_normalizePresetName, getSkipMap, isExcludedWith, hlp_injectHeaderHelpButton, hlp_openManualByUuid, toPreview, toPretty, copyPlainText } from "./helpers.js";
import { LT, BBMM_ID } from "./localization.js";
const SETTING_SETTINGS_PRESETS = "settingsPresetsUser"; // user-scoped store defined in settings.js
const SETTINGS_PRESETS_STORAGE_FILE = "settings-presets.json";
let _settingsPresetCache = null;	// GM: persistent storage store
let _playerPresetCache = null;		// Player: user-scoped setting store

const BBMM_V2_WINDOWS = new Map(); // id -> app

const AppV2 = foundry?.applications?.api?.ApplicationV2;
if (!AppV2) {
    DL(1, "settings-presets.js | ApplicationV2 base class not found.");
}

/* =======================================================================
	{HELPERS}
======================================================================= */

// fetch JSON from URL with no-cache
async function hlp_fetchJSON(url) {
    const res = await fetch(url, { cache: "no-store" });

    if (res.status === 404) return null; // Missing file is expected on first run / before migration

    if (!res.ok) return null;

    try {
        return await res.json();
    } catch (err) {
        DL(2, "settings-presets.js | hlp_fetchJSON(): failed to parse JSON", {
            url,
            err,
        });
        return null;
    }
}

// Verify that presets storage directory exists by probing the known settings file
async function hlp_verifyPresetsDir() {
    try {
        const res = await fetch(`bbmm-data/${SETTINGS_PRESETS_STORAGE_FILE}`, { cache: "no-store" });
        // 200 or 404 both mean the directory is reachable; only network errors mean it isn't
        return res.ok || res.status === 404;
    } catch (err) {
        DL(3, "settings-presets.js | hlp_verifyPresetsDir(): missing or inaccessible", { err });
        return false;
    }
}

// Sanitize settings presets structure
function hlp_sanitizeSettingsPresets(raw) {
    // just ensure object or empty object
    return raw && typeof raw === "object" ? raw : {};
}

// Sanitize user inclusions structure
function hlp_sanitizeUserInclusions(raw) {
    if (!raw || typeof raw !== "object") return { settings: [], modules: [] };
    return {
        settings: Array.isArray(raw.settings) ? raw.settings : [],
        modules: Array.isArray(raw.modules) ? raw.modules : [],
    };
}

// Read presets from persistent storage file 
export async function hlp_readSettingsPresetsFromStorage() {
    try {
        const data = await hlp_fetchJSON(`bbmm-data/${SETTINGS_PRESETS_STORAGE_FILE}`);
        return hlp_sanitizeSettingsPresets(data);
    } catch (err) {
        DL(2, "settings-presets.js | hlp_readSettingsPresetsFromStorage(): fetch failed", err);
    }

    return null;
}

// Write presets to persistent storage file 
async function hlp_writeSettingsPresetsToStorage(obj) {
    const okDir = await hlp_verifyPresetsDir();
    if (!okDir) return false;

    // Make a JSON-safe copy so Foundry types (ex: Color) don't stringify into {}
    const safe = foundry.utils.deepClone(obj ?? {});

    const coerce = (v) => {
        if (v == null || typeof v !== "object") return v;

        // Arrays: recurse
        if (Array.isArray(v)) return v.map(coerce);

        // Plain object: recurse keys
        if (v.constructor === Object) {
            for (const k of Object.keys(v)) v[k] = coerce(v[k]);
            return v;
        }

        // Non-plain objects (Color, Set, Map, etc.): try to convert to something stable
        try {
            // Many Foundry objects give meaningful string output (Color -> "#rrggbb")
            const s = String(v);
            if (s && s !== "[object Object]") return s;
        } catch {}

        // Last resort: leave it alone (may stringify to {})
        return v;
    };

    for (const presetName of Object.keys(safe)) {
        safe[presetName] = coerce(safe[presetName]);
    }

    // Compact JSON; indentation can double the size and trip proxy body limits (413)
    const payload = JSON.stringify(safe);
    const file = new File([payload], SETTINGS_PRESETS_STORAGE_FILE, {
        type: "application/json",
    });

    try {
        const res = await foundry.applications.apps.FilePicker.implementation.upload("data", `bbmm-data`, file, {
            notify: false,
        });

        if (!res || (!res.path && !res.url)) {
            DL(
                3,
                "settings-presets.js | hlp_writeSettingsPresetsToStorage(): upload returned no path/url",
                res
            );
            // Core swallows HTTP errors (ex: 413 from a proxy) and returns {}
            ui.notifications.error(
                `${LT.errors.presetUploadRejected({
                    size: Math.ceil(file.size / 1024),
                })}.`
            );
            return false;
        }

        DL(
            "settings-presets.js | hlp_writeSettingsPresetsToStorage(): wrote presets to persistent storage",
            res
        );
        return true;
    } catch (err) {
        DL(
            3,
            "settings-presets.js | hlp_writeSettingsPresetsToStorage(): uploadPersistent failed",
            err
        );
        return false;
    }
}

/* Deep equals for settings values */
function hlp_valuesEqual(a, b) {
    try {
        if (foundry?.utils?.isPropertyEqual)
            return foundry.utils.isPropertyEqual(a, b);
        return JSON.stringify(a) === JSON.stringify(b);
    } catch (err) {
        DL(2, "settings-presets.js | hlp_valuesEqual(): compare failed", err);
        return a === b;
    }
}

/* V2 Window Registry */
Hooks.on("renderDialogV2", (app) => {
    try {
        if (app?.id) BBMM_V2_WINDOWS.set(app.id, app);
    } catch (e) {
        DL(2, "settings-presets.js | renderDialogV2: registry failed", e);
    }
});

/* V2 Window Unregistry */
Hooks.on("closeDialogV2", (app) => {
    try {
        if (app?.id) BBMM_V2_WINDOWS.delete(app.id);
    } catch (e) {
        DL(2, "settings-presets.js | closeDialogV2: unregistry failed", e);
    }
});

function hlp_normalizeToEntries(bbmmExport) {
    // Build skip map once (EXPORT_SKIP + userExclusions)
    const skip = getSkipMap();

    DL("settings-presets.js | hlp_normalizeToEntries(): start");

    const entries = [];
    const excludedModules = [];		
    const excludedSettings = [];
    try {
        const scopes = ["world", "client", "user"];
        for (const scope of scopes) {
            const bucket = bbmmExport?.[scope];
            if (!bucket || typeof bucket !== "object") continue;

            for (const namespace of Object.keys(bucket)) {
                // Skip whole module if excluded
                if (isExcludedWith(skip, namespace)) {
                    excludedModules.push(`${namespace} (${scope})`);
                    continue;
                }

                const settings = bucket[namespace];
                if (!settings || typeof settings !== "object") continue;

                for (const key of Object.keys(settings)) {
                    // Skip specific setting if excluded
                    if (isExcludedWith(skip, namespace, key)) {
                        excludedSettings.push(`${namespace}.${key} (${scope})`);
                        continue;
                    }

                    const value = settings[key];
                    entries.push({
                        namespace,
                        key,
                        scope,
                        // Use json-safe helper if present
                        value:
                            typeof hlp_toJsonSafe === "function"
                                ? hlp_toJsonSafe(value)
                                : value,
                    });
                }
            }
        }
    } catch (e) {
        DL(3, "settings-presets.js | hlp_normalizeToEntries(): failed", {
            message: e?.message,
            stack: e?.stack,
            partial: {
                entries: entries.length,
                excludedModules: excludedModules.length,
                excludedSettings: excludedSettings.length,
            },
        });
        throw e;
    }

    // Stable sort: scope -> namespace -> key
    entries.sort(
        (a, b) =>
            String(a.scope ?? "").localeCompare(String(b.scope ?? "")) ||
            String(a.namespace ?? "").localeCompare(
                String(b.namespace ?? "")
            ) ||
            String(a.key ?? "").localeCompare(String(b.key ?? ""))
    );

    DL("settings-presets.js | hlp_normalizeToEntries(): produced entries", {
        count: entries.length,
        excludedModules,
        excludedSettings,
    });
    return entries;
}

/* Default preset name suggestion ======================================= */
function hlp_defaultPresetName() {
    const d = new Date();
    const pad = (n) => `${n}`.padStart(2, "0");
    return `${LT.imported()} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(
        d.getDate()
    )} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* Find an existing preset key, case-insensitively (defaults to the GM store) */
function hlp_findExistingSettingsPresetKey(name, presets = svc_getSettingsPresets()) {
    const wanted = hlp_normalizePresetName(name);
    for (const k of Object.keys(presets)) {
        if (hlp_normalizePresetName(k) === wanted) return k;
    }
    return null;
}

/* JSON (de)hydration helpers so Sets/Maps survive JSON.stringify ======== */
function hlp_toJsonSafe(value, seen = new WeakSet(), path = "", depth = 0) {
    const here = path || "<root>";
    let out;

    // primitives / null
    if (
        value == null ||
        (typeof value !== "object" && typeof value !== "function")
    ) {
        out = value;
        return out;
    }

    // Primitive wrapper objects (String/Number/Boolean), treat as their primitive value.
    // Use constructor === not instanceof so Foundry subclasses (Color extends Number,
    // etc.) are NOT intercepted here and instead fall through to the duplicate() path
    // which calls their toJSON() correctly (e.g. Color.toJSON() → "#rrggbb").
    if (value.constructor === String) return value.toString();
    if (value.constructor === Number) return value.valueOf();
    if (value.constructor === Boolean) return value.valueOf();

    // cycle guard
    if (seen.has(value)) {
        out = "[[Circular]]";
        return out;
    }
    seen.add(value);

    // Sets / Maps
    if (value instanceof Set) {
        out = { __type: "Set", value: [...value] };
        return out;
    }
    if (value instanceof Map) {
        out = { __type: "Map", value: Object.fromEntries(value) };
        return out;
    }

    // Foundry Collection -> plain object
    try {
        if (
            typeof foundry !== "undefined" &&
            foundry.utils?.Collection &&
            value instanceof foundry.utils.Collection
        ) {
            const obj = Object.fromEntries(value.entries());
            out = {};
            for (const [k, v] of Object.entries(obj))
                out[k] = hlp_toJsonSafe(v, seen, `${here}.${k}`, depth + 1);
            return out;
        }
    } catch {}

    // Arrays
    if (Array.isArray(value)) {
        out = value.map((v, i) =>
            hlp_toJsonSafe(v, seen, `${here}[${i}]`, depth + 1)
        );
        return out;
    }

    // Generic objects: prefer Foundry duplicate, then fallback to safe enumerate
    try {
        if (foundry?.utils?.duplicate) {
            const dup = foundry.utils.duplicate(value);
            if (dup && dup !== value) {
                // duplicate() may return a primitive (e.g. Color -> "#rrggbb" via toJSON)
                // returning it directly prevents Object.entries() treating a string as array-like
                if (typeof dup !== "object") return dup;
                if (Array.isArray(dup))
                    out = dup.map((v, i) =>
                        hlp_toJsonSafe(v, seen, `${here}[${i}]`, depth + 1)
                    );
                else {
                    out = {};
                    for (const [k, v] of Object.entries(dup))
                        out[k] = hlp_toJsonSafe(
                            v,
                            seen,
                            `${here}.${k}`,
                            depth + 1
                        );
                }
                return out;
            }
        }
    } catch {}

    // Non-plain objects with a meaningful string representation (e.g. Foundry Color)
    // Mirrors the coerce() logic in hlp_writeSettingsPresetsToStorage
    try {
        const s = String(value);
        if (s && s !== "[object Object]") return s;
    } catch {}

    // Fallback: shallow enumerate safely
    out = {};
    for (const k of Object.keys(value)) {
        let v;
        try {
            v = value[k];
        } catch {
            v = "[[GetterError]]";
        }
        out[k] = hlp_toJsonSafe(v, seen, `${here}.${k}`, depth + 1);
    }

    return out;
}

/* Revives JSON-safe wrappers back into real Sets/Maps recursively ======= */
function hlp_fromJsonSafe(value) {
    if (Array.isArray(value)) return value.map((v) => hlp_fromJsonSafe(v));
    if (value && typeof value === "object") {
        if (value.__type === "Set")
            return new Set((value.value ?? []).map((v) => hlp_fromJsonSafe(v)));
        if (value.__type === "Map")
            return new Map(
                Object.entries(value.value ?? {}).map(([k, v]) => [
                    k,
                    hlp_fromJsonSafe(v),
                ])
            );
        // Recover char-indexed objects left by the old String-wrapper bug
        const recovered = hlp_uncharsIfNeeded(value);
        if (recovered !== value) return recovered;
        const out = {};
        for (const [k, v] of Object.entries(value))
            out[k] = hlp_fromJsonSafe(v);
        return out;
    }
    return value;
}

/* Detect and reverse char-indexed string objects produced by the old bug ===
   When a String wrapper object (new String("#41aa7d")) was enumerated with
   Object.keys(), it produced {"0":"#","1":"4","2":"1",...}. This function
   detects that pattern and reassembles the original string. */
function hlp_uncharsIfNeeded(v) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const keys = Object.keys(v);
    if (!keys.length) return v;
    for (let i = 0; i < keys.length; i++) {
        if (keys[i] !== String(i) || typeof v[String(i)] !== "string" || v[String(i)].length !== 1) return v;
    }
    return keys.map((k) => v[k]).join("");
}

/* Detect plain empty object (not Array, not null, no keys) =========== */
function hlp_isPlainEmptyObject(v) {
    return (
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        Object.keys(v).length === 0
    );
}

/* Correct non-plain types in a bbmm-settings envelope ================ */
function hlp_schemaCorrectNonPlainTypes(out) {
    for (const [fullKey, cfg] of game.settings.settings.entries()) {
        const [namespace, key] = fullKey.split(".");
        const scope =
            cfg?.scope === "user"
                ? "user"
                : cfg?.scope === "client"
                ? "client"
                : "world";
        const bucket = out?.[scope]?.[namespace];
        if (!bucket) continue;

        const current = bucket[key];

        // Fix Sets/Maps that flattened
        if (cfg?.type === Set || cfg?.type === Map) {
            const flattened =
                !current ||
                (typeof current === "object" &&
                    !Array.isArray(current) &&
                    Object.keys(current).length === 0);
            const wrongSet =
                cfg.type === Set &&
                !(
                    current &&
                    (current.__type === "Set" || Array.isArray(current))
                );
            const wrongMap =
                cfg.type === Map &&
                !(
                    current &&
                    (current.__type === "Map" ||
                        (current &&
                            typeof current === "object" &&
                            !Array.isArray(current)))
                );
            if (flattened || wrongSet || wrongMap) {
                try {
                    bucket[key] = hlp_toJsonSafe(
                        game.settings.get(namespace, key)
                    );
                } catch {
                    bucket[key] =
                        cfg.type === Set
                            ? { __type: "Set", value: [] }
                            : { __type: "Map", value: {} };
                }
            }
        }

        // If schema expects Object and we captured {}, but live has data, re-pull it
        if (
            (cfg?.type === Object || !cfg?.type) &&
            current &&
            typeof current === "object" &&
            !Array.isArray(current) &&
            Object.keys(current).length === 0
        ) {
            try {
                const live = game.settings.get(namespace, key);
                if (
                    live &&
                    typeof live === "object" &&
                    Object.keys(live).length > 0
                ) {
                    bucket[key] = hlp_toJsonSafe(live);
                }
            } catch {}
        }
    }
}

/* Return true if this setting exists in the registry ================= */
function hlp_isRegisteredSetting(namespace, key) {
    const fullKey = `${namespace}.${key}`;
    return game.settings?.settings?.has(fullKey) === true;
}

/* Simple char-diff highlight for small strings ======================== */
function hlp_diffHighlight(oldVal, newVal) {
    try {
        const oldStr =
            typeof oldVal === "string"
                ? oldVal
                : JSON.stringify(oldVal, null, 2);
        const newStr =
            typeof newVal === "string"
                ? newVal
                : JSON.stringify(newVal, null, 2);

        // naive char-by-char diff
        let out = "";
        for (let i = 0; i < newStr.length; i++) {
            const ch = newStr[i];
            if (i >= oldStr.length || oldStr[i] !== ch) {
                out += `<span style="color:#f55;background:rgba(255, 0, 0, 0)">${hlp_esc(
                    ch
                )}</span>`;
            } else {
                out += hlp_esc(ch);
            }
        }
        return out;
    } catch (err) {
        DL(2, "settings-presets.js | hlp_diffHighlight(): error", err);
        return esc(String(newVal));
    }
}

/* =======================================================================
	{SERVICES}
======================================================================= */

/* Collect module settings by scope (GM: all scopes, non-GM: client only) */
async function svc_collectAllModuleSettings({ includeDisabled = false, includeHidden = false } = {}) {
    // Build a bbmm-settings envelope
    const isGM = game.user.isGM;
    const out = {
        type: "bbmm-settings",
        created: new Date().toISOString(),
        world: {},
        client: {},
        user: {},
    };
    const sysId = game.system.id;

    // Build skip map from EXPORT_SKIP + persistent exclusions file (NO game.settings)
    const skipMap = new Map(EXPORT_SKIP ?? new Map());

    let includedPairs = new Set();
    let includedModules = new Set();

    // Read inclusions + exclusions from persistent storage lists =====================
    try {
        const inc = hlp_sanitizeUserInclusions(await hlp_fetchJSON(`bbmm-data/user-inclusions.json`));
        const arrSettings = Array.isArray(inc?.settings) ? inc.settings : [];
        const arrModules = Array.isArray(inc?.modules) ? inc.modules : [];

        includedPairs = new Set(
            arrSettings.map((s) => `${s?.namespace ?? ""}.${s?.key ?? ""}`)
        );
        includedModules = new Set(arrModules.map((ns) => String(ns ?? "")));

        DL(
            "settings-presets.js | svc_collectAllModuleSettings(): inclusions loaded (storage)",
            {
                settings: includedPairs.size,
                modules: includedModules.size,
            }
        );
    } catch (e) {
        DL(
            2,
            "settings-presets.js | svc_collectAllModuleSettings(): failed to load inclusions (storage)",
            e
        );
    }

	// Exclusions: persistent storage file =====================================
    try {
		// Load exclusions; the Array.isArray guards below tolerate any shape
        const exc = await hlp_fetchJSON(foundry.utils.getRoute("bbmm-data/user-exclusions.json"));
        const excModules = Array.isArray(exc?.modules) ? exc.modules : [];
        const excSettings = Array.isArray(exc?.settings) ? exc.settings : [];

        // Entire modules → add "*"
        for (const ns of excModules) {
            if (!ns) continue;
            const set = skipMap.get(ns) ?? new Set();
            set.add("*");
            skipMap.set(ns, set);
        }

        // Specific settings [{ namespace, key }]
        for (const ent of excSettings) {
            if (!ent?.namespace || !ent?.key) continue;
            const set = skipMap.get(ent.namespace) ?? new Set();
            set.add(ent.key);
            skipMap.set(ent.namespace, set);
        }

        DL(
            "settings-presets.js | svc_collectAllModuleSettings(): exclusions loaded (storage)",
            {
                modules: excModules.length,
                settings: excSettings.length,
            }
        );
    } catch (e) {
        DL(
            2,
            "settings-presets.js | svc_collectAllModuleSettings(): failed to load exclusions (storage)",
            e
        );
    }

    // Collect settings ==============================================================
    const excluded = [];		// buckets, one summary instead of per-setting lines
    const failed = [];
    try {
        for (const def of game.settings.settings.values()) {
            const { namespace, key, scope } = def;
            if (!namespace || !key) continue;

            // Players can't read world-scope settings
            if (scope === "world" && !isGM) continue;

            /* Hidden settings gate =======================================================
				- Skip hidden (config:false) by default
				- Always include if explicitly added via Inclusions Manager (pair OR module)
				- Include all hidden only when includeHidden === true
			============================================================================ */
            const isHidden = def?.config === false;
            const forceIncludeHidden =
                includedPairs.has(`${namespace}.${key}`) ||
                includedModules.has(namespace);
            if (isHidden) {
                if (!forceIncludeHidden && !includeHidden) continue;
            }

            // Respect includeDisabled; let core + system through
            if (!includeDisabled) {
                if (namespace !== "core" && namespace !== sysId) {
                    const mod = game.modules.get(namespace);
                    if (!mod?.active) continue;
                }
            }

            // EXPORT_SKIP + user-exclusions.json, inclusions do NOT override these
            if (
                isExcludedWith(skipMap, namespace) ||
                isExcludedWith(skipMap, namespace, key)
            ) {
                excluded.push(`${namespace}.${key}`);
                continue;
            }

            // Read the value
            let value;
            try {
                value = game.settings.get(namespace, key);
            } catch (e) {
                failed.push({ id: `${namespace}.${key}`, reason: "get", message: e?.message });
                continue;
            }

            // Bucket by scope and store (JSON-safe)
            const bucket =
                scope === "world"
                    ? out.world
                    : scope === "client"
                    ? out.client
                    : out.user;
            bucket[namespace] ??= {};
            try {
                bucket[namespace][key] =
                    typeof hlp_toJsonSafe === "function"
                        ? hlp_toJsonSafe(value)
                        : value;
            } catch (e) {
                failed.push({ id: `${namespace}.${key}`, reason: "toJsonSafe", message: e?.message });
                bucket[namespace][key] = value;
            }
        }

        // Summary
        const countNs = (obj) =>
            Object.values(obj).reduce((n, ns) => n + Object.keys(ns).length, 0);
        DL("settings-presets.js | svc_collectAllModuleSettings(): collected", {
            counts: {
                world: countNs(out.world),
                client: countNs(out.client),
                user: countNs(out.user),
            },
            excluded: excluded.length,
            failed: failed.length,
        });
        if (failed.length) DL(2, "settings-presets.js | svc_collectAllModuleSettings(): some settings failed", { failed });
    } catch (e) {
        DL(3, "settings-presets.js | svc_collectAllModuleSettings(): FAILED", {
            message: e?.message,
            stack: e?.stack,
            partial: { excluded: excluded.length, failed: failed.length },
        });
        throw e;
    }

    return out;
}

/* Apply a bbmm-settings envelope to live settings ==================== */
async function svc_applySettingsExport(exportData) {
    // Validate envelope
    if (!exportData || exportData.type !== "bbmm-settings") {
        ui.notifications.error(`${LT.errors.notBBMMFile()}.`);
        return { applied: [], skipped: [], missingModules: new Set() };
    }

    // Scope permissions
    const isGM = game.user.isGM;
    const scopes = isGM ? ["world", "client", "user"] : ["client", "user"];

    // Exclusions: build once
    const skip = getSkipMap();

    // Inclusions: hidden settings are only applied if explicitly included
    let includedPairs = new Set();
    let includedModules = new Set();
    try {
        const inc = hlp_sanitizeUserInclusions(await hlp_fetchJSON(`bbmm-data/user-inclusions.json`));
        includedPairs = new Set(
            (inc?.settings ?? []).map((s) => `${s?.namespace ?? ""}.${s?.key ?? ""}`)
        );
        includedModules = new Set((inc?.modules ?? []).map((ns) => String(ns ?? "")));
    } catch (e) {
        DL(2, "settings-presets.js | svc_applySettingsExport(): failed to load inclusions", e);
    }

    const applied = [];
    const skipped = [];
    const missingModules = new Set();
    const excluded = [];		// log buckets, one summary instead of per-entry lines
    const hiddenSkipped = [];
    const failed = [];

    for (const scope of scopes) {
        const tree = exportData[scope] || {};
        for (const [namespace, entries] of Object.entries(tree)) {
            // Exclude entire namespace first
            if (isExcludedWith(skip, namespace)) {
                excluded.push(`${namespace}.* (${scope})`);
                continue;
            }

            // If module isn't core/system and not installed, record as missing and skip
            if (
                namespace !== "core" &&
                namespace !== game.system.id &&
                !game.modules.has(namespace)
            ) {
                missingModules.add(namespace);
                continue;
            }

            for (const [key, value] of Object.entries(entries)) {
                // Exclude specific setting if needed
                if (isExcludedWith(skip, namespace, key)) {
                    excluded.push(`${namespace}.${key} (${scope})`);
                    continue;
                }

                // Ensure setting exists and scope matches
                const def = [...game.settings.settings.values()].find(
                    (d) => d.namespace === namespace && d.key === key
                );
                if (!def) {
                    skipped.push(`${namespace}.${key}`);
                    continue;
                }
                if (def.scope !== scope) {
                    skipped.push(`${namespace}.${key}`);
                    continue;
                }

                // Hidden setting gate: skip config:false settings not in inclusions
                if (def?.config === false) {
                    const inInclusions =
                        includedPairs.has(`${namespace}.${key}`) ||
                        includedModules.has(namespace);
                    if (!inInclusions) {
                        hiddenSkipped.push(`${namespace}.${key}`);
                        skipped.push(`${namespace}.${key}`);
                        continue;
                    }
                }

                // Permission: world requires GM
                if (def.scope === "world" && !isGM) {
                    skipped.push(`${namespace}.${key}`);
                    continue;
                }

                try {
                    // Type info
                    const cfg = game.settings.settings.get(
                        `${namespace}.${key}`
                    );

                    // Hydrate from JSON-safe
                    let hydrated = hlp_fromJsonSafe(value);

                    /* Back-compat: old exports stored {} for Set/Map, treat as empty */
                    if (cfg?.type === Set && hlp_isPlainEmptyObject(value))
                        hydrated = new Set();
                    if (cfg?.type === Map && hlp_isPlainEmptyObject(value))
                        hydrated = new Map();

                    /* Coerce if caller didn't tag but type is known */
                    if (cfg?.type === Set && !(hydrated instanceof Set)) {
                        if (Array.isArray(hydrated))
                            hydrated = new Set(hydrated);
                        else hydrated = new Set();
                    }
                    if (cfg?.type === Map && !(hydrated instanceof Map)) {
                        if (
                            hydrated &&
                            typeof hydrated === "object" &&
                            !Array.isArray(hydrated)
                        ) {
                            hydrated = new Map(Object.entries(hydrated));
                        } else {
                            hydrated = new Map();
                        }
                    }

                    /* If schema expects POJO but we have a Map, coerce */
                    if (cfg?.type === Object && hydrated instanceof Map) {
                        hydrated = Object.fromEntries(hydrated);
                    }

                    // Apply
                    await game.settings.set(namespace, key, hydrated);
                    applied.push(`${namespace}.${key}`);
                } catch (e) {
                    failed.push({ id: `${namespace}.${key}`, message: e?.message });
                    skipped.push(`${namespace}.${key}`);
                }
            }
        }
    }

    DL("settings-presets.js | svc_applySettingsExport(): applied", {
        applied: applied.length,
        skipped: skipped.length,
        missingModules: missingModules.size,
        excluded: excluded.length,
        hiddenSkipped: hiddenSkipped.length,
        failed: failed.length,
    });
    if (failed.length) DL(2, "settings-presets.js | svc_applySettingsExport(): some sets failed", { failed });

    // Prompt reload
    const doReload = await foundry.applications.api.DialogV2.confirm({
        window: { title: `${LT.titleReload()}?` },
        content: `<p>${LT.promptReload()}?</p>`,
        ok: { label: LT.buttons.reload() },
        modal: true,
    });
    if (doReload) location.reload();

    return { applied, skipped, missingModules };
}

/* Conflict-safe Preset Save Rename/Overwrite/Cancel prompt =========== */
function svc_askSettingsPresetConflict(existingKey) {
    return new Promise((resolve) => {
        new foundry.applications.api.DialogV2({
            window: { title: LT.titlePresetExists(), modal: true },
            content: `
				<p>${LT.settingPresetExists({ name: hlp_esc(existingKey) })}.</p>
				<p>${LT.errors.existsPrompt()}?</p>
			`,
            buttons: [
                {
                    action: "overwrite",
                    label: LT.errors.overwrite(),
                    default: true,
                    callback: () => resolve("overwrite"),
                },
                {
                    action: "rename",
                    label: LT.errors.rename(),
                    callback: () => resolve("rename"),
                },
                {
                    action: "cancel",
                    label: LT.buttons.cancel(),
                    callback: () => resolve("cancel"),
                },
            ],
            submit: () => {},
            rejectClose: false,
        }).render(true);
    });
}

/* Save a preset into the store ======================================= */
async function svc_savePresetToSettings(presetName, selectedEntries) {
    try {
        // Ensure cache is loaded (GM: persistent storage, non-GM: user setting)
        await svc_loadSettingsPresets();

        const current = foundry.utils.duplicate(svc_getSettingsPresets()) || {};
        const now = Date.now();

        current[presetName] ??= { created: now, updated: now, items: [] };
        current[presetName].updated = now;
        current[presetName].items = selectedEntries;

        // IMPORTANT: use the unified writer so GM goes to persistent storage JSON
        await svc_setSettingsPresets(current);

        DL(
            `settings-presets.js | svc_savePresetToSettings(): saved preset "${presetName}" with ${selectedEntries.length} entries`
        );
        return current[presetName];
    } catch (e) {
        DL(3, "settings-presets.js | svc_savePresetToSettings(): failed", {
            message: e?.message,
            stack: e?.stack,
        });
        throw e;
    }
}

/* Save Settings Preset with conflict resolution ====================== */
async function svc_saveSettingsPreset(name, payload) {
    const rawInput = String(name).trim();
    let finalName = rawInput;

    // Guard: if cache is empty, re-read from disk before writing to avoid wiping existing presets
    if (!_settingsPresetCache || Object.keys(_settingsPresetCache).length === 0) {
        await svc_loadSettingsPresets();
    }

    const all = svc_getSettingsPresets();
    const existingKey = hlp_findExistingSettingsPresetKey(rawInput);

    // Store a copy of the original payload
    const storedPayload = payload;
    // If a preset with this name exists already, decide how to handle it.
    if (existingKey) {
        const choice = await svc_askSettingsPresetConflict(existingKey);
        if (choice === "cancel") return { status: "cancel" };
        if (choice === "overwrite") finalName = existingKey;
        if (choice === "rename") {
            const newName = await ui_promptRenamePreset(rawInput);
            if (!newName) return { status: "cancel" };
            finalName = newName;
        }
    }

    // Preserve "entries" flattening behavior
    const flatView = hlp_normalizeToEntries(storedPayload)?.entries ?? [];
    const stored = flatView.length
        ? { ...storedPayload, entries: flatView }
        : storedPayload;

    all[finalName] = stored;
    await svc_setSettingsPresets(all);

    return { status: "saved", name: finalName };
}

/* Get all saved presets from settings store ============================ */
function svc_getSettingsPresets() {
    return _settingsPresetCache && typeof _settingsPresetCache === "object"
        ? _settingsPresetCache
        : {};
}

/* Save all presets to settings store (GM: persistent storage) ======= */
async function svc_setSettingsPresets(obj) {
    const clean = hlp_sanitizeSettingsPresets(obj);
    _settingsPresetCache = clean;

    // GM: persistent storage JSON only (NO flags, NO migration)
    const ok = await hlp_writeSettingsPresetsToStorage(clean);
    if (!ok) {
        DL(
            3,
            "settings-presets.js | svc_setSettingsPresets(): FAILED (GM storage path)"
        );
        throw new Error(
            "Failed to write settings presets to persistent storage."
        );
    }

    DL("settings-presets.js | svc_setSettingsPresets(): OK (GM storage path)");
}

/* Hydrate a stored preset into a bbmm-settings envelope { world, client, user }.
   Mirrors the load/preview conversion: items/entries arrays become scope buckets,
   an already-typed export is returned unchanged. Unregistered settings are dropped. */
function hlp_presetToEnvelope(preset) {
    if (!preset) return null;
    if (preset.type) return preset;
    const flat = Array.isArray(preset.items)
        ? preset.items
        : Array.isArray(preset.entries)
        ? preset.entries
        : null;
    if (!flat) return preset;

    const out = { type: "bbmm-settings", created: new Date().toISOString(), world: {}, client: {}, user: {} };
    for (const e of flat) {
        if (!e || typeof e.namespace !== "string" || typeof e.key !== "string") continue;
        if (!hlp_isRegisteredSetting(e.namespace, e.key)) continue;
        const scope = e.scope === "world" ? "world" : e.scope === "user" ? "user" : "client";
        out[scope][e.namespace] ??= {};
        out[scope][e.namespace][e.key] = e.value;
    }
    return out;
}

/* Plan setting changes between live settings and a bbmm-export envelope */
async function svc_planSettingsChanges(env) {
    const rows = [];
    const excluded = [];		// buckets, one summary instead of per-skip lines
    const hiddenSkipped = [];
    try {
        DL("settings-presets.js | svc_planSettingsChanges(): start");

        if (!env || typeof env !== "object" || env.type !== "bbmm-settings") {
            DL(
                2,
                "settings-presets.js | svc_planSettingsChanges(): invalid envelope"
            );
            return rows;
        }

        // Build unified skip map (EXPORT_SKIP + userExclusions)
        const skipMap = getSkipMap();

        // Inclusions: hidden settings are only planned if explicitly included
        let planIncludedPairs = new Set();
        let planIncludedModules = new Set();
        try {
            const inc = hlp_sanitizeUserInclusions(await hlp_fetchJSON(`bbmm-data/user-inclusions.json`));
            planIncludedPairs = new Set(
                (inc?.settings ?? []).map((s) => `${s?.namespace ?? ""}.${s?.key ?? ""}`)
            );
            planIncludedModules = new Set((inc?.modules ?? []).map((ns) => String(ns ?? "")));
        } catch (e) {
            DL(2, "settings-presets.js | svc_planSettingsChanges(): failed to load inclusions", e);
        }

        for (const scope of ["world", "client", "user"]) {
            const S = env?.[scope];
            if (!S || typeof S !== "object") continue;

            for (const [ns, nsObj] of Object.entries(S)) {
                if (!nsObj || typeof nsObj !== "object") continue;

                for (const [key, next] of Object.entries(nsObj)) {
                    // must exist
                    if (!hlp_isRegisteredSetting(ns, key)) continue;
                    const full = `${ns}.${key}`;
                    const cfg = game?.settings?.settings?.get?.(full);
                    if (!cfg) continue;

                    // Skip specific setting if excluded
                    if (isExcludedWith(skipMap, ns, key)) {
                        excluded.push(`${ns}.${key} (${scope})`);
                        continue;
                    }

                    // Hidden setting gate: mirror apply-time behavior
                    if (cfg?.config === false) {
                        const inInclusions =
                            planIncludedPairs.has(`${ns}.${key}`) ||
                            planIncludedModules.has(ns);
                        if (!inInclusions) {
                            hiddenSkipped.push(`${ns}.${key}`);
                            continue;
                        }
                    }

                    // compare, normalize through hlp_toJsonSafe so non-plain types
                    // (e.g. Foundry Color objects) serialize the same way as stored values
                    let current;
                    try {
                        current = hlp_toJsonSafe(game.settings.get(ns, key));
                    } catch {}

                    if (!hlp_valuesEqual(current, next)) {
                        const name =
                            cfg?.name && String(cfg.name).trim()
                                ? String(cfg.name)
                                : key;
                        rows.push({ ns, key, name, scope, current, next });
                    }
                }
            }
        }

        DL("settings-presets.js | svc_planSettingsChanges(): done", {
            rows: rows.length,
            excluded: excluded.length,
            hiddenSkipped: hiddenSkipped.length,
        });
        return rows;
    } catch (err) {
        DL(3, "settings-presets.js | svc_planSettingsChanges(): error", {
            error: err,
            partial: { rows: rows.length, excluded: excluded.length, hiddenSkipped: hiddenSkipped.length },
        });
        return rows;
    }
}

// Load the GM preset store from its persistent-storage JSON
export async function svc_loadSettingsPresets(opts = {}) {
    const FN = "settings-presets.js | svc_loadSettingsPresets():";

    const force = Boolean(opts?.force);

    // Cache guard
    if (!force && _settingsPresetCache !== null) {
        DL(`${FN} cache hit`, {
            count: Object.keys(_settingsPresetCache || {}).length,
        });
        return _settingsPresetCache;
    }

    if (force) {
        DL(`${FN} force reload requested, clearing cache`);
        _settingsPresetCache = null;
    }

    // GM: load from persistent storage JSON ONLY
    try {
        const fromStorage = await hlp_readSettingsPresetsFromStorage();
        _settingsPresetCache = hlp_sanitizeSettingsPresets(fromStorage);

        DL(`${FN} GM loaded from persistent storage`, {
            count: Object.keys(_settingsPresetCache || {}).length,
        });

        return _settingsPresetCache;
    } catch (err) {
        _settingsPresetCache = {};
        DL(2, `${FN} GM failed to load from persistent storage`, err);
        return _settingsPresetCache;
    }
}

/* =======================================================================
	{PLAYER SETTINGS PRESETS}
	Separate, user-scoped store (game.settings "settingsPresetsUser").
	Always a player feature; no persistent storage, no GM branching.
======================================================================= */

/* Get cached player presets =========================================== */
function svc_getPlayerSettingsPresets() {
    return _playerPresetCache && typeof _playerPresetCache === "object"
        ? _playerPresetCache
        : {};
}

/* Load player presets from user-scoped setting ======================== */
export async function svc_loadPlayerSettingsPresets(opts = {}) {
    const FN = "settings-presets.js | svc_loadPlayerSettingsPresets():";
    const force = Boolean(opts?.force);

    // Cache guard
    if (!force && _playerPresetCache !== null) {
        DL(`${FN} cache hit`, {
            count: Object.keys(_playerPresetCache || {}).length,
        });
        return _playerPresetCache;
    }

    if (force) {
        DL(`${FN} force reload requested, clearing cache`);
        _playerPresetCache = null;
    }

    try {
        _playerPresetCache = hlp_sanitizeSettingsPresets(
            game.settings.get(BBMM_ID, SETTING_SETTINGS_PRESETS) || {}
        );
        DL(`${FN} loaded from user setting store`, {
            count: Object.keys(_playerPresetCache || {}).length,
        });
        return _playerPresetCache;
    } catch (err) {
        _playerPresetCache = {};
        DL(2, `${FN} failed to load user setting store`, err);
        return _playerPresetCache;
    }
}

/* Save player presets to user-scoped setting ========================== */
export async function svc_setPlayerSettingsPresets(obj) {
    const clean = hlp_sanitizeSettingsPresets(obj);
    _playerPresetCache = clean;

    try {
        DL("settings-presets.js | svc_setPlayerSettingsPresets(): writing bbmm.settingsPresetsUser");
        await game.settings.set(BBMM_ID, SETTING_SETTINGS_PRESETS, clean);
        DL("settings-presets.js | svc_setPlayerSettingsPresets(): OK");
    } catch (e) {
        DL(3, "settings-presets.js | svc_setPlayerSettingsPresets(): FAILED", {
            name: e?.name,
            message: e?.message,
            stack: e?.stack,
            key: `${BBMM_ID}.${SETTING_SETTINGS_PRESETS}`,
        });
        throw e;
    }
}

/* Save a player preset with conflict resolution ======================= */
async function svc_savePlayerSettingsPreset(name, payload) {
    const rawInput = String(name).trim();
    let finalName = rawInput;

    // Guard: if cache is empty, re-read before writing to avoid wiping existing presets
    if (!_playerPresetCache || Object.keys(_playerPresetCache).length === 0) {
        await svc_loadPlayerSettingsPresets();
    }

    const all = svc_getPlayerSettingsPresets();
    const existingKey = hlp_findExistingSettingsPresetKey(rawInput, all);

    const storedPayload = payload;
    // If a preset with this name exists already, decide how to handle it.
    if (existingKey) {
        const choice = await svc_askSettingsPresetConflict(existingKey);
        if (choice === "cancel") return { status: "cancel" };
        if (choice === "overwrite") finalName = existingKey;
        if (choice === "rename") {
            const newName = await ui_promptRenamePreset(rawInput);
            if (!newName) return { status: "cancel" };
            finalName = newName;
        }
    }

    // Preserve "entries" flattening behavior
    const flatView = hlp_normalizeToEntries(storedPayload)?.entries ?? [];
    const stored = flatView.length
        ? { ...storedPayload, entries: flatView }
        : storedPayload;

    all[finalName] = stored;
    await svc_setPlayerSettingsPresets(all);

    return { status: "saved", name: finalName };
}

/* =======================================================================
	{UI HELPERS}
======================================================================= */

/*	Rename Prompt ===================================================== */
function ui_promptRenamePreset(defaultName) {
    return new Promise((resolve) => {
        new foundry.applications.api.DialogV2({
            window: { title: LT.renameSettingPreset(), modal: true },
            content: `
				<div style="display:flex;gap:.5rem;align-items:center;">
					<label style="min-width:7rem;">${LT.newName()}</label>
					<input name="newName" type="text" value="${hlp_esc(
                        defaultName
                    )}" autofocus style="flex:1;">
				</div>
			`,
            buttons: [
                {
                    action: "ok",
                    label: LT.buttons.save(),
                    default: true,
                    callback: (_ev, btn) =>
                        resolve(btn.form.elements.newName?.value?.trim() || ""),
                },
                {
                    action: "cancel",
                    label: LT.buttons.cancel(),
                    callback: () => resolve(null),
                },
            ],
            submit: () => {},
            rejectClose: false,
        }).render(true);
    });
}

/* Open the import wizard ================================================
	- `data` is the parsed JSON object from file.
======================================================================== */
export async function ui_openSettingsImportWizard(data) {
    try {
        // If no data was passed in, prompt the user to pick a JSON file
        const json = data || (await pickJsonFile());
        if (!json) {
            DL(
                "settings-presets.js | ui_openSettingsImportWizard(): no JSON provided/selected"
            );
            return;
        }

        // Normalize to flat entries array
        const normalizeToEntriesCompat = (jsonIn) => {
            /** @type {{namespace:string,key:string,value:any,scope:'world'|'client'|'user',config:boolean}[]} */
            const entries = [];

            // Push all settings in a bucket into the flat entries array
            const pushBucket = (bucket, scope) => {
                if (!bucket || typeof bucket !== "object") return;
                for (const [ns, settings] of Object.entries(bucket)) {
                    if (!settings || typeof settings !== "object") continue;
                    for (const [key, val] of Object.entries(settings)) {
                        const isObj = val && typeof val === "object";
                        const value = isObj && "value" in val ? val.value : val;
                        const cfg =
                            isObj && "config" in val ? !!val.config : true;
                        const scp =
                            isObj &&
                            (val.scope === "world" ||
                                val.scope === "client" ||
                                val.scope === "user")
                                ? val.scope
                                : scope;
                        entries.push({
                            namespace: ns,
                            key,
                            value,
                            scope: scp,
                            config: cfg,
                        });
                    }
                }
            };

            if (jsonIn?.world || jsonIn?.client || jsonIn?.user) {
                pushBucket(jsonIn.world, "world");
                pushBucket(jsonIn.client, "client");
                pushBucket(jsonIn.user, "user");
            } else if (
                jsonIn?.settings &&
                typeof jsonIn.settings === "object"
            ) {
                pushBucket(jsonIn.settings, "client");
            }

            const moduleList = [
                ...new Set(entries.map((e) => e.namespace)),
            ].sort();
            return { entries, moduleList };
        };

        const normalized = normalizeToEntriesCompat(json);

        if (!normalized.entries.length) {
            ui.notifications.warn(`${LT.errors.noSettingsFound()}.`);
            DL(
                "settings-presets.js | ui_openSettingsImportWizard(): Import Wizard: 0 entries after normalization",
                { json }
            );
            return;
        }

        DL(
            `settings-presets.js | ui_openSettingsImportWizard(): Import Wizard: normalized ${normalized.entries.length} entries from ${normalized.moduleList.length} namespaces`
        );

        // Guard: verify base class is available before we construct
        if (!AppV2) {
            DL(
                3,
                "settings-presets.js | ui_openSettingsImportWizard(): ui_openSettingsImportWizard(): AppV2 base missing",
                { AppV2 }
            );
            return;
        }

        // Construct with a try/catch to isolate ctor failures
        let app;
        try {
            app = new BBMMImportWizard({ json, normalized });
            app.render(true);
        } catch (ctorErr) {
            DL(
                "settings-presets.js | ui_openSettingsImportWizard(): BBMM Import Wizard: constructor failed",
                ctorErr
            );
            ui.notifications.error(`${LT.errors.importWizFailedCon()}.`);
            return;
        }

        // Render with a try/catch to isolate render failures
        try {
            await app.render(true);
        } catch (renderErr) {
            DL(
                "settings-presets.js | settings-presets.js | ui_openSettingsImportWizard(): BBMM Import Wizard render failed",
                renderErr
            );
            ui.notifications.error(`${LT.errors.importWizFailRen()}.`);
            return;
        }
    } catch (err) {
        // If anything else goes wrong, log and notify
        DL(
            "settings-presets.js | ui_openSettingsImportWizard(): failed to open",
            err
        );
        ui.notifications.error(`${LT.errors.importWizFailOpen()}.`);
    }
}

/* Preview the changes that would be made by applying a preset ======== */
function ui_openPresetPreview(rows, presetName = "") {
    try {
        DL(
            `settings-presets.js | ui_openPresetPreview(): open rows=${
                rows?.length ?? 0
            }`
        );

        const esc = (s) =>
            typeof hlp_esc === "function"
                ? hlp_esc(s)
                : String(s ?? "").replace(
                      /[&<>"']/g,
                      (c) =>
                          ({
                              "&": "&amp;",
                              "<": "&lt;",
                              ">": "&gt;",
                              '"': "&quot;",
                              "'": "&#39;",
                          }[c])
                  );

        // Stable stringify so object key order doesn't create fake diffs
        const stableStringify = (value, space = 2) => {
            const seen = new WeakSet();

            const sortDeep = (v) => {
                if (v === null || v === undefined) return v;

                // Preserve primitives
                const t = typeof v;
                if (t === "string" || t === "number" || t === "boolean")
                    return v;

                // Primitive wrapper objects produce char-indexed keys, unwrap them.
                // Use constructor === so Foundry subclasses (Color extends Number) fall
                // through to the plain-object path and get their own serialization.
                if (v.constructor === String) return v.toString();
                if (v.constructor === Number) return v.valueOf();
                if (v.constructor === Boolean) return v.valueOf();

                // Avoid circular explosions
                if (t === "object") {
                    if (seen.has(v)) return "[Circular]";
                    seen.add(v);
                }

                // Arrays
                if (Array.isArray(v)) return v.map(sortDeep);

                // Sets -> arrays
                if (v instanceof Set) return Array.from(v).map(sortDeep);

                // Maps -> sorted object
                if (v instanceof Map) {
                    const obj = {};
                    for (const [k, val] of Array.from(v.entries()).sort(
                        ([a], [b]) => String(a).localeCompare(String(b))
                    )) {
                        obj[String(k)] = sortDeep(val);
                    }
                    return obj;
                }

                // Plain object
                if (t === "object") {
                    // Recover char-indexed objects (old String-wrapper serialization bug)
                    const recovered = hlp_uncharsIfNeeded(v);
                    if (recovered !== v) return recovered;
                    const obj = {};
                    for (const key of Object.keys(v).sort((a, b) =>
                        a.localeCompare(b)
                    )) {
                        obj[key] = sortDeep(v[key]);
                    }
                    return obj;
                }

                // Fallback
                return String(v);
            };

            try {
                return JSON.stringify(sortDeep(value), null, space);
            } catch (e) {
                return String(value);
            }
        };

        // Turn any value into a canonical string for compare + display
        const canonText = (v) => {
            // Normalize simple cases
            if (v === undefined) return "undefined";
            if (v === null) return "null";

            // Recover char-indexed objects from the old String-wrapper bug so they
            // compare/display the same as the correctly-serialized primitive string.
            const uncharred = hlp_uncharsIfNeeded(v);
            if (uncharred !== v) v = uncharred;

            // If it's already a string, try to treat JSON strings as JSON
            if (typeof v === "string") {
                const s = v.trim();

                // Avoid turning normal strings into weird per-char objects
                // Only parse if it looks like JSON object/array
                if (
                    (s.startsWith("{") && s.endsWith("}")) ||
                    (s.startsWith("[") && s.endsWith("]"))
                ) {
                    try {
                        const parsed = JSON.parse(s);
                        return stableStringify(parsed, 2);
                    } catch {
                        // Not valid JSON, display raw
                        return v;
                    }
                }

                return v;
            }

            // Numbers/bools
            if (typeof v === "number" || typeof v === "boolean")
                return String(v);

            // Objects/arrays: stable JSON
            return stableStringify(v, 2);
        };

        // Only keep rows that actually differ after canonicalization
        const normRows = (rows ?? [])
            .map((r) => {
                const curText = canonText(r.current);
                const nextText = canonText(r.next);
                return { ...r, __curText: curText, __nextText: nextText };
            })
            .filter((r) => r.__curText !== r.__nextText);

        const COL = "70px 120px 300px 1fr 1fr";
        const CELL_STYLE = "padding:.25rem .5rem;min-width:0;overflow:hidden;";
        const LINE_LIMIT = 10;
        const PRE_STYLE = "margin:0;white-space:pre-wrap;word-break:break-word;";
        const COLLAPSED_H = `calc(${LINE_LIMIT} * 1.4em)`;
        const IND_STYLE = "font-size:10px;opacity:.6;margin-top:.15rem;user-select:none;";
        const fmtVal = (htmlContent, lineCount) => {
            if (lineCount <= LINE_LIMIT)
                return `<pre style="${PRE_STYLE}">${htmlContent}</pre>`;
            const moreText = LT.previewMoreLines({ count: lineCount - LINE_LIMIT });
            const collapseText = LT.previewCollapse();
            return `<pre class="bbmm-pp-collapsible" style="${PRE_STYLE}max-height:${COLLAPSED_H};overflow:hidden;">${htmlContent}</pre>`
                + `<div class="bbmm-pp-more-ind" data-more="${esc(moreText)}" data-collapse="${esc(collapseText)}" style="${IND_STYLE}">▼ ${esc(moreText)}</div>`;
        };
        const ROW_STYLE = `display:grid;grid-template-columns:${COL};align-items:start;border-bottom:1px solid rgba(255,255,255,.06);font-size:12px;`;
        const body = normRows
            .map((r) => {
                const curLines = r.__curText.split("\n").length;
                const nextLines = r.__nextText.split("\n").length;
                const expandable = curLines > LINE_LIMIT || nextLines > LINE_LIMIT;
                return `
			<div class="bbmm-pp-row" ${expandable ? `data-expandable="1"` : ""} style="${ROW_STYLE}${expandable ? "cursor:pointer;" : ""}">
				<div style="${CELL_STYLE}white-space:nowrap;">${esc(r.scope ?? "")}</div>
				<div style="${CELL_STYLE}white-space:nowrap;">${esc(r.ns)}</div>
				<div style="${CELL_STYLE}word-break:break-word;">
					<span data-tooltip="${esc(`${r.ns}.${r.key}`)}" title="${esc(`${r.ns}.${r.key}`)}" style="cursor:help;">${esc(game.i18n.localize(r.name) || r.key)}</span>
				</div>
				<div style="${CELL_STYLE}">${fmtVal(esc(r.__curText), curLines)}</div>
				<div style="${CELL_STYLE}">${fmtVal(hlp_diffHighlight(r.__curText, r.__nextText), nextLines)}</div>
			</div>
		`;
            })
            .join("");

        const content = `
			<div style="display:flex;justify-content:space-between;align-items:center;gap:.5rem;margin-bottom:.5rem;">
				<h3 style="margin:.25rem 0;">${esc(LT.titlePresetPreview?.() ?? "Preset changes preview")}</h3>
				<div style="opacity:.8;">${esc(presetName)} — ${normRows.length} change${normRows.length === 1 ? "" : "s"}</div>
			</div>
			${normRows.length === 0
                ? `<p style="opacity:.75;margin:0;">${esc(LT.noChangesDetected?.() ?? "No changes detected.")}</p>`
                : `<div style="border:1px solid var(--color-border,#444);border-radius:6px;overflow:hidden;">
					<div style="display:grid;grid-template-columns:${COL};border-bottom:1px solid var(--color-border,#444);padding:.35rem .5rem;font-weight:600;font-size:12px;">
						<div>Scope</div><div>Namespace</div><div>Setting</div><div>Current</div><div>New</div>
					</div>
					<div style="overflow-y:auto;overflow-x:hidden;max-height:60vh;">${body}</div>
				</div>`
            }
		`;

        const hookId = Hooks.on("renderDialogV2", (app) => {
            if (app.id !== "bbmm-preset-preview") return;
            Hooks.off("renderDialogV2", hookId);
            app.element.addEventListener("click", (e) => {
                if (e.target.closest("button, a, input, select, textarea")) return;
                const row = e.target.closest("[data-expandable='1']");
                if (!row) return;
                const pres = row.querySelectorAll(".bbmm-pp-collapsible");
                const inds = row.querySelectorAll(".bbmm-pp-more-ind");
                const collapsed = pres[0]?.style.maxHeight !== "";
                pres.forEach((p) => { p.style.maxHeight = collapsed ? "" : COLLAPSED_H; });
                inds.forEach((ind) => {
                    ind.textContent = collapsed ? `▲ ${ind.dataset.collapse}` : `▼ ${ind.dataset.more}`;
                });
            });
        });

        new foundry.applications.api.DialogV2({
            id: "bbmm-preset-preview",
            window: {
                title: LT.titlePresetPreview?.() ?? "Preset changes preview",
            },
            position: { width: Math.round(Math.min(1200, window.innerWidth - 100) * 0.8) },
            content,
            buttons: [
                {
                    action: "close",
                    label: LT.buttons.close?.() ?? "Close",
                    default: true,
                },
            ],
            submit: () => "close",
        }).render(true);
    } catch (err) {
        DL(3, "settings-presets.js | ui_openPresetPreview(): error", err);
        ui.notifications.error(
            LT.errors.failedOpenPreview?.() ?? "Failed to open preview."
        );
    }
}

/* Import Wizard App ================================================== */
class BBMMImportWizard extends AppV2 {
    constructor(state) {
        super({
            id: "bbmm-import-wizard",
            title: LT.titleImportSettingsPreset(),
            width: 700,
            height: "auto",
            resizable: true,
        });
        this.bbmmState = state;
    }

    static get defaultOptions() {
        return foundry.utils.mergeObject(
            super.defaultOptions,
            {
                tag: "section",
                class: ["bbmm-import-app"],
                position: { width: 700, height: 600, top: 100, left: 100 },
                window: { title: LT.titleImportSettingsPreset() },
            },
            { inplace: false }
        );
    }

    async _renderHTML() {
        // {Render the BBMM Import Wizard form}
        return `
			<form class="bbmm-import" style="display:flex;flex-direction:column;gap:.5rem;height:100%;">
				<div style="display:flex;gap:.5rem;align-items:center;">
					<label style="min-width:12rem;">${LT.promptWhatImport()}?</label>
					<select name="mode">
						<option value="all" selected>${LT.allSettings()}</option>
						<option value="modules">${LT.selectModules()}</option>
						<option value="settings">${LT.selectSettings()}</option>
					</select>
					
				</div>

				<div style="display:flex;gap:.5rem;align-items:center;">
					<label style="min-width:12rem;">${LT.presetName()}</label>
					<input type="text" name="presetName" placeholder="${LT.myPreset()}" required>
				</div>

				<div id="bbmm-list" style="
					flex: 1;
					overflow: auto;
					max-height: 60vh;  /* prevents going off screen */
					border: 1px solid var(--color-border-dark-5);
					border-radius: 6px;
					padding: .5rem;">
				</div>

				<footer style="display:flex;justify-content:flex-end;gap:.5rem;">
					<button type="button" data-action="cancel">${LT.buttons.cancel()}</button>
					<button type="button" data-action="import" class="default">${LT.buttons.importToPreset()}</button>
				</footer>
			</form>
		`;
    }

    // Inject HTML via innerHTML (never replaceChildren), then cache refs and wire listeners
    async _replaceHTML(result, _options) {
        try {
            const win = this.element;
            const contentRegion = win.querySelector(".window-content") || win;

            // Make the content flex so the center panel can scroll
            contentRegion.style.display = "flex";
            contentRegion.style.flexDirection = "column";
            contentRegion.style.height = "100%";
            contentRegion.style.minHeight = "0";

            // Inject the HTML
            const htmlStr =
                result instanceof HTMLElement
                    ? result.innerHTML
                    : String(result ?? "");
            contentRegion.innerHTML = htmlStr;

            // Cache handles we'll use later
            this._root = contentRegion;
            this._form = contentRegion.querySelector("form.bbmm-import");
            this._list = contentRegion.querySelector("#bbmm-list");

            // Wire listeners on next tick
            setTimeout(() => this.activateListeners(), 0);
        } catch (e) {
            DL(
                "settings-presets.js | BBMMImportWizard: _replaceHTML failed",
                e
            );
            throw e;
        }
    }

    activateListeners() {
        // Prevent double‑wiring if AppV2 rerenders or we get called twice
        if (this._wired) {
            DL(
                "settings-presets.js | activateListeners(): activateListeners skipped (already wired)"
            );
            return;
        }
        this._wired = true;

        // Root + cached refs from _replaceHTML
        const root = this._root || this.element;
        const form = this._form || root?.querySelector("form.bbmm-import");
        const list = this._list || root?.querySelector("#bbmm-list");

        DL(
            "settings-presets.js | activateListeners(): activateListeners called",
            {
                hasRoot: !!root,
                hasForm: !!form,
                hasList: !!list,
            }
        );

        if (!root || !form || !list) {
            DL(
                "settings-presets.js | activateListeners(): BBMM Import Wizard: form or #bbmm-list not found (post-activate)"
            );
            return;
        }

        // Ensure buttons are non-submitting buttons
        form.querySelectorAll("button[data-action]").forEach((b) =>
            b.setAttribute("type", "button")
        );

        // Field handles
        const modeSel = form.elements.namedItem("mode");
        const presetName = form.elements.namedItem("presetName");

        // Set a friendly default name if empty
        if (!presetName.value) presetName.value = hlp_defaultPresetName();

        // Paint the center panel based on mode and then recenter the window.
        const paint = () => {
            const mode = modeSel.value;
            if (mode === "all") this.#paintAll(list);
            else if (mode === "modules") this.#paintModules(list);
            else this.#paintSettings(list);

            // Recalculate height and recenter so window never grows off-screen
            this.setPosition({ height: "auto", left: null, top: null });
            DL("settings-presets.js | paint() done and window re-centered", {
                mode,
            });
        };

        // Prevent default form submission (which could cause double events)
        form.addEventListener("submit", (ev) => {
            ev.preventDefault();
            DL(
                "settings-presets.js | BBMMImportWizard(): blocked default form submit"
            );
        });

        // Mode changes repaint and recenter
        modeSel.addEventListener("change", paint);

        // Cancel button closes the wizard
        form.querySelector('[data-action="cancel"]')?.addEventListener(
            "click",
            () => {
                DL(
                    "settings-presets.js | BBMMImportWizard: cancel clicked, closing"
                );
                this.close();
            }
        );

        // Import button: overwrite check, save, refresh, close
        form.querySelector('[data-action="import"]')?.addEventListener(
            "click",
            async (ev) => {
                try {
                    ev.preventDefault();
                    if (this._inFlight) return; // Already processing; ignore further clicks
                    this._inFlight = true;

                    const name = presetName.value.trim();
                    if (!name) {
                        ui.notifications.warn(`${LT.importNamePrompt()}.`);
                        this._inFlight = false;
                        return;
                    }

                    // Duplicate name check (single prompt)
                    const allPresets =
                        game.settings.get(BBMM_ID, SETTING_SETTINGS_PRESETS) ||
                        {};
                    if (allPresets[name]) {
                        const confirmed =
                            await foundry.applications.api.DialogV2.confirm({
                                window: {
                                    title: LT.errors.conflictTitleExists(),
                                },
                                content: `<p>${LT.settingPresetExists({
                                    name: name,
                                })}. ${LT.errors.overwrite()}?</p>`,
                                defaultYes: false,
                                ok: { label: LT.errors.overwrite() },
                                cancel: { label: LT.buttons.cancel() },
                            });
                        if (!confirmed) {
                            this._inFlight = false;
                            return;
                        }
                    }

                    const selected = this.#collectSelected(modeSel.value, list);
                    if (!selected.length) {
                        ui.notifications.warn(
                            `${LT.errors.noEntrySelected()}.`
                        );
                        this._inFlight = false;
                        return;
                    }

                    // Disable UI to prevent double‑clicks
                    const importBtn = form.querySelector(
                        '[data-action="import"]'
                    );
                    const cancelBtn = form.querySelector(
                        '[data-action="cancel"]'
                    );
                    importBtn?.setAttribute("disabled", "true");
                    cancelBtn?.setAttribute("disabled", "true");
                    form.setAttribute("aria-busy", "true");

                    ui.notifications.info(
                        `${LT.importingToPreset({
                            count: selected.length,
                            name: name,
                        })}…`
                    );
                    DL(
                        `settings-presets.js | BBMMImportWizard: starting import of ${selected.length} entries to "${name}"`
                    );

                    // Close the window first; the async save continues in the background
                    this.close();

                    // Perform the save
                    const preset = await svc_savePresetToSettings(
                        name,
                        selected
                    );
                    DL(
                        "settings-presets.js | BBMMImportWizard: savePresetToSettings OK",
                        { name, count: selected.length }
                    );

                    DL(
                        "settings-presets.js | BBMMImportWizard: Reopening Settings Preset Manager after import"
                    );
                    openSettingsPresetManager();
                    Hooks.callAll("bbmm:importPreset", {
                        name,
                        items: preset.items,
                    });

                    // Final toast after completion
                    ui.notifications.info(`${LT.importComplete()}.`);
                } catch (e) {
                    DL(
                        3,
                        "settings-presets.js | Import Wizard: failed to save preset",
                        { message: e?.message, stack: e?.stack }
                    );
                    ui.notifications.error(`${LT.errors.savePresetFail()}.`);
                } finally {
                    this._inFlight = false;
                }
            }
        );

        // Initial paint when dialog opens
        paint();
    }

    /** All Settings mode: simple message with count */
    #paintAll(list) {
        const total = this.bbmmState.normalized.entries.length;
        list.innerHTML = `
			<div style="padding:.25rem;">
				<em>${LT.allSettingsMsg({ count: total })}.</em>
			</div>
		`;
    }

    /** Modules mode: checkbox per namespace, with counts */
    #paintModules(list) {
        const { moduleList, entries } = this.bbmmState.normalized;
        const counts = new Map();
        for (const e of entries)
            counts.set(e.namespace, (counts.get(e.namespace) || 0) + 1);

        const rows = moduleList
            .map(
                (ns) => `
			<label style="display:flex;align-items:center;gap:.5rem;padding:.25rem .5rem;border-radius:4px;">
				<input type="checkbox" class="bbmm-ns" data-ns="${ns}" checked>
				<span style="flex:1;"><b>${ns}</b> <span class="notes">(${
                    counts.get(ns) || 0
                } ${LT.settings()})</span></span>
			</label>
		`
            )
            .join("");

        list.innerHTML = rows || `<em>${LT.errors.noModulesDet()}.</em>`;
    }

    /** Settings mode: all keys grouped by namespace, with per-namespace master toggles */
    #paintSettings(list) {
        const { entries } = this.bbmmState.normalized;
        const sorted = [...entries].sort(
            (a, b) =>
                a.namespace.localeCompare(b.namespace) ||
                a.key.localeCompare(b.key)
        );

        const blocks = [];
        let currentNs = null;
        for (const e of sorted) {
            // Start a new fieldset whenever the namespace changes
            if (e.namespace !== currentNs) {
                if (currentNs !== null) blocks.push(`</div></fieldset>`);
                currentNs = e.namespace;
                blocks.push(`
					<fieldset style="border:1px solid var(--color-border-dark-5);border-radius:6px;padding:.25rem .5rem;margin-bottom:.25rem;">
						<legend style="font-weight:600;">
							<label style="display:inline-flex;gap:.5rem;align-items:center;">
								<input type="checkbox" class="bbmm-ns-master" data-ns="${currentNs}" checked>
								${currentNs}
							</label>
						</legend>
						<div style="display:flex;flex-direction:column;gap:.125rem;">
				`);
            }
            blocks.push(`
				<label style="display:flex;gap:.5rem;align-items:center;padding:.125rem .25rem;">
					<input type="checkbox" class="bbmm-setting" data-ns="${
                        e.namespace
                    }" data-key="${e.key}" checked>
					<span style="flex:1;"><code>${e.key}</code> <span class="notes">[${e.scope}${
                e.config ? "" : ", hidden"
            }]</span></span>
				</label>
			`);
        }
        if (currentNs !== null) blocks.push(`</div></fieldset>`);

        list.innerHTML =
            blocks.join("") || `<em>${LT.errors.noSettingsDet()}.</em>`;

        // Master checkbox toggles all child settings for that namespace
        list.querySelectorAll(".bbmm-ns-master").forEach((el) => {
            el.addEventListener("change", (ev) => {
                const ns = ev.currentTarget.dataset.ns;
                list.querySelectorAll(`.bbmm-setting[data-ns="${ns}"]`).forEach(
                    (cb) => {
                        cb.checked = ev.currentTarget.checked;
                    }
                );
            });
        });
    }

    /** Collect entries based on the current mode and which checkboxes are ticked */
    #collectSelected(mode, list) {
        const all = this.bbmmState.normalized.entries;

        if (mode === "all") return all;

        if (mode === "modules") {
            const chosen = new Set(
                [...list.querySelectorAll(".bbmm-ns:checked")].map(
                    (el) => el.dataset.ns
                )
            );
            return all.filter((e) => chosen.has(e.namespace));
        }

        // Settings mode: only include checked ns/key pairs
        const wanted = new Set(
            [...list.querySelectorAll(".bbmm-setting:checked")].map(
                (el) => `${el.dataset.ns}::${el.dataset.key}`
            )
        );
        return all.filter((e) => wanted.has(`${e.namespace}::${e.key}`));
    }
}

/* Settings Preset Manager (GM) ======================================== */
// Toolbox pane: GM settings preset manager
export async function mountSettingsPresetGM(container) {
    const root = container;
    let _index = {};

    const rerender = async () => {
        await svc_loadSettingsPresets();

        // Build list from flat persistent storage map (global presets)
        const map = svc_getSettingsPresets();
    const list = [];

    for (const [name, preset] of Object.entries(map)) {
        if (!name) continue;

        list.push({
            id: name, // select value
            name,
            preset: preset && typeof preset === "object" ? preset : {},
        });
    }

    // Sort alphabetically
    list.sort((a, b) => a.name.localeCompare(b.name));

    // Index for fast lookup on click actions
    const presetIndex = {};
    for (const p of list) presetIndex[p.id] = p;

    DL(
        "settings-presets.js | openSettingsPresetManager(): merged presets list built",
        {
            total: list.length,
        }
    );

    // table rows, one per preset with per-row action buttons
    const rows = list.length
        ? list.map((p) => {
            const fullName = hlp_esc(p.name);
            const displayName = p.name.length > 40
                ? hlp_esc(p.name.slice(0, 37)) + "..."
                : fullName;
            return `
            <tr style="border-bottom:1px solid rgba(255,255,255,.06);">
                <td data-action="pick-name" data-preset-id="${hlp_esc(p.id)}" title="${fullName} (${hlp_esc(LT.clickNameToFill())})" style="padding:.25rem .5rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;">${displayName}</td>
                <td style="padding:.25rem .5rem;">
                    <div style="display:flex;gap:.25rem;justify-content:flex-end;flex-wrap:wrap;">
                        <button type="button" data-action="load"    data-preset-id="${hlp_esc(p.id)}">${LT.buttons.load()}</button>
                        <button type="button" data-action="preview" data-preset-id="${hlp_esc(p.id)}">${LT.buttons.preview()}</button>
                        <button type="button" data-action="update"  data-preset-id="${hlp_esc(p.id)}">${LT.buttons.update()}</button>
                        <button type="button" data-action="rename"  data-preset-id="${hlp_esc(p.id)}">${LT.errors.rename()}</button>
                        <button type="button" data-action="delete"  data-preset-id="${hlp_esc(p.id)}">${LT.buttons.delete()}</button>
                    </div>
                </td>
            </tr>
        `;
        }).join("")
        : `<tr><td colspan="2" style="text-align:center;font-style:italic;padding:.5rem;">${LT.lockPresets.noPresets?.() ?? "No presets saved."}</td></tr>`;

    // content markup: save section at top, scrollable list below
    const content = `
        <section class="bbmm-preset-manager-root" style="width:100%;display:flex;flex-direction:column;gap:.75rem;">
            <p style="margin:0;">${LT.presetSaveCurrentSettings()}:</p>
            <div style="display:flex;gap:.5rem;align-items:center;">
                <input name="newName" type="text" placeholder="${LT.newSettingPresetName()}…" style="flex:1;">
                <button type="button" data-action="save-current">${LT.buttons.saveCurrentSettings()}</button>
            </div>
            <div style="display:flex;gap:.75rem;align-items:center;flex-wrap:wrap;">
                <label><input type="checkbox" name="includeDisabled" checked> ${LT.incDisabledModules()}</label>
                <label><input type="checkbox" name="includeHidden"> ${LT.includeHidden()}</label>
            </div>
            <div style="font-size:.85em;color:var(--color-text-light-7);">${LT.noteSaveBeforeLoad()}.</div>
            <div style="overflow-y:auto;max-height:210px;">
                <table style="width:100%;border-collapse:collapse;">
                    <thead style="position:sticky;top:0;background:var(--color-bg,#1a1a1a);z-index:1;">
                        <tr style="border-bottom:1px solid var(--color-border-dark-5);">
                            <th style="text-align:left;padding:.25rem .5rem;">${LT.savedSettingsPresets()}</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </section>
    `;

        container.innerHTML = content;
        _index = presetIndex;
    };

    // Single delegated click handler for all actions (bound once).
    container.addEventListener("click", async (ev) => {
            // Left-click a preset name to fill the save field, so Save Current overwrites that preset
            const nameCell = ev.target?.closest?.('[data-action="pick-name"]');
            if (nameCell) {
                const id = nameCell.dataset.presetId ?? "";
                const p = id ? _index[id] : null;
                const input = root.querySelector('input[name="newName"]');
                if (p && input) {
                    input.value = p.name;
                    input.focus();
                }
                return;
            }

            const btn = ev.target;
            if (!(btn instanceof HTMLButtonElement)) return;
            const action = btn.dataset.action || "";
            if (
                ![
                    "save-current",
                    "load",
                    "update",
                    "rename",
                    "delete",
                    "preview",
                ].includes(action)
            )
                return;

            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();

            // Read controls directly from the dialog root
            const txt = root.querySelector('input[name="newName"]');
            const chk = root.querySelector('input[name="includeDisabled"]');

            const selected = btn.dataset.presetId ?? "";
            const newName = txt ? String(txt.value ?? "").trim() : "";
            const includeDisabled = !!(chk && chk.checked);

            DL(
                `settings-presets.js | openSettingsPresetManager(): \naction = ${action} \nselected = ${selected} \nnewName = ${newName} \nincludeDisabled = ${includeDisabled}`
            );

            // Read "include hidden" request
            const chkHidden = root.querySelector('input[name="includeHidden"]');
            const includeHiddenRaw = !!(chkHidden && chkHidden.checked);

            // [GM only] If 'Save hidden settings' enabled, display "warning" that hidden settings
            // will not be imported unless included in the inclusions/exclusions manager. 
            let includeHiddenFinal = false;
            if (includeHiddenRaw) {
                if (game.user.isGM) {
                    await new Promise((resolve) => {
                        new foundry.applications.api.DialogV2({
                            window: { title: LT.includeHiddenWarnTitle(), modal: true },
                            position: { width: 450 },
                            content: `<div style="display:flex;flex-direction:column;gap:.5rem;">
							<p>${LT.includeHiddenWarnMsg()}</p>
							${LT.includeHiddenWarnLink?.() || ""}
						</div>`,
                            buttons: [
                                { action: "ok", label: LT.buttons.ok?.() ?? "OK", default: true, callback: () => resolve() },
                            ],
                            submit: () => {},
                            rejectClose: false,
                        }).render(true);
                    });
                }
                includeHiddenFinal = true;
            }

            // Guard: name required for save-current
            if (action === "save-current" && !newName) {
                ui.notifications.warn(`${LT.promptNameSettingsPreset()}.`);
                return;
            }

            try {
                // SAVE CURRENT -> collect current settings and save as new preset
                if (action === "save-current") {
                    const payload = await svc_collectAllModuleSettings({
                        includeDisabled,
                        includeHidden: includeHiddenFinal,
                    });
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): save-current, collected payload",
                        {
                            counts: {
                                world: Object.keys(payload.world ?? {}).length,
                                client: Object.keys(payload.client ?? {})
                                    .length,
                                user: Object.keys(payload.user ?? {}).length,
                            },
                        }
                    );

                    // Normalize schema types
                    hlp_schemaCorrectNonPlainTypes(payload);
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): save-current, schema corrected"
                    );

                    // Save preset (overwrites if same name already exists)
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): save-current, calling svc_saveSettingsPreset",
                        { name: newName }
                    );
                    const res = await svc_saveSettingsPreset(
                        `${newName}`,
                        payload
                    );
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): save-current, save result",
                        res
                    );
                    if (res?.status !== "saved") return;

                    ui.notifications.info(
                        `${LT.savedSettingsPreset({ name: res.name })}.`
                    );

                    // Mark this preset as the drift baseline
                    await svc_stampSettingsBaseline(res.name);

                    // Refresh list
                    rerender();
                    return;
                }

                // UPDATE -> collect current settings and overwrite selected preset
                if (action === "update") {
                    if (!selected) {
                        ui.notifications.warn(`${LT.selectSettingsPreset()}.`);
                        return;
                    }

                    // Collect fresh current settings
                    const payload = await svc_collectAllModuleSettings({
                        includeDisabled,
                        includeHidden: includeHiddenFinal,
                    });
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): update, collected payload",
                        {
                            counts: {
                                world: Object.keys(payload.world ?? {}).length,
                                client: Object.keys(payload.client ?? {})
                                    .length,
                                user: Object.keys(payload.user ?? {}).length,
                            },
                        }
                    );

                    // Normalize schema types
                    hlp_schemaCorrectNonPlainTypes(payload);
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): update, schema corrected"
                    );

                    // Save over the selected name
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): update, calling svc_saveSettingsPreset",
                        { name: selected }
                    );
                    const res = await svc_saveSettingsPreset(
                        `${selected}`,
                        payload
                    );
                    DL(
                        "settings-presets.js | openSettingsPresetManager(): update, save result",
                        res
                    );
                    if (res?.status !== "saved") return;

                    ui.notifications.info(
                        `${LT.updatedSettingsPreset({ name: selected })}.`
                    );

                    // Mark this preset as the drift baseline
                    await svc_stampSettingsBaseline(selected);

                    // Refresh list
                    rerender();
                    return;
                }

                // LOAD -> apply the selected preset to current settings
                if (action === "load") {
                    // Hardening: applying a GM preset writes world-scope settings
                    if (!game.user.isGM) {
                        DL(2, "settings-presets.js | openSettingsPresetManager(): load blocked for non-GM");
                        return;
                    }
                    if (!selected)
                        return ui.notifications.warn(
                            `${LT.selectSettingsPresetLoad()}.`
                        );
                    const picked = _index[selected];
                    const preset = picked?.preset;
                    if (!preset) return;

                    const skippedMissing = [];

                    const ok = await foundry.applications.api.DialogV2.confirm({
                        window: { title: LT.titleApplySettingsPreset() },
                        content: `<p>${LT.titleApplySettingsPreset()} <b>${hlp_esc(
                            selected
                        )}</b>?</p>`,
                        ok: { label: LT.buttons.apply() },
                        modal: true,
                    });
                    if (!ok) return;

                    let payload = preset;

                    // items: [...] or entries: [...] -> hydrate to bbmm-settings envelope
                    const flat = Array.isArray(preset?.items)
                        ? preset.items
                        : Array.isArray(preset?.entries)
                        ? preset.entries
                        : null;

                    if (!preset?.type && flat) {
                        // Build a proper bbmm-settings export envelope
                        const out = {
                            type: "bbmm-settings",
                            created: new Date().toISOString(),
                            world: {},
                            client: {},
                            user: {},
                        };

                        for (const e of flat) {
                            if (
                                !e ||
                                typeof e.namespace !== "string" ||
                                typeof e.key !== "string"
                            )
                                continue;

                            // Skip unregistered
                            if (!hlp_isRegisteredSetting(e.namespace, e.key)) {
                                skippedMissing.push(`${e.namespace}.${e.key}`);
                                continue;
                            }

                            const scope =
                                e.scope === "world"
                                    ? "world"
                                    : e.scope === "user"
                                    ? "user"
                                    : "client";
                            out[scope][e.namespace] ??= {};
                            out[scope][e.namespace][e.key] = e.value;
                        }

                        payload = out;
                        DL(
                            `settings-presets.js | openSettingsPresetManager(): Load converted preset "${selected}" with ${flat.length} entries to bbmm-settings envelope`,
                            payload
                        );
                    }

                    // Safety: ignore accidental nested world wrappers
                    if (payload?.type === "bbmm-settings") {
                        const stripWorldNameNest = (bucket) => {
                            // If bucket has exactly one key and that key looks like a world id/name, unwrap it
                            const keys = Object.keys(bucket || {});
                            if (keys.length === 1) {
                                const k = keys[0];
                                const maybe = bucket[k];
                                if (
                                    maybe &&
                                    typeof maybe === "object" &&
                                    Object.values(maybe).every(
                                        (v) => v && typeof v === "object"
                                    )
                                ) {
                                    return maybe;
                                }
                            }
                            return bucket;
                        };
                        payload.world = stripWorldNameNest(payload.world);
                        payload.client = stripWorldNameNest(payload.client);
                        payload.user = stripWorldNameNest(payload.user);
                    }

                    if (skippedMissing.length) {
                        ui.notifications?.warn(
                            `${LT.skippedSettingsApply({
                                count: skippedMissing.length,
                            })}.`
                        );
                        DL(
                            `settings-presets.js | openSettingsPresetManager(): Skipped for missing modules/settings:\n${skippedMissing.join(
                                "\n"
                            )}`
                        );
                    }

                    // Mark this preset as the drift baseline (current == preset after
                    // apply). Stamp BEFORE applying: svc_applySettingsExport may
                    // location.reload() when a reloadable setting changes, which would
                    // otherwise pre-empt the stamp and leave the ignore/snooze flags set.
                    await svc_stampSettingsBaseline(selected);

                    // Apply
                    await svc_applySettingsExport(payload);
                    return;
                }

                // PREVIEW -> show a diff of what would change if we loaded the selected preset
                if (action === "preview") {
                    DL(`settings-presets.js | Preview button clicked`);
                    // Same selected check as load
                    if (!selected)
                        return ui.notifications.warn(
                            `${LT.selectSettingsPresetLoad()}.`
                        );
                    const preset = svc_getSettingsPresets()[selected];
                    if (!preset) return;

                    try {
                        DL(
                            `settings-presets.js | openSettingsPresetManager(): preview preset "${selected}"`
                        );

                        // Build the same payload (items/entries -> envelope)
                        const payload = hlp_presetToEnvelope(preset);

                        // Compute differences only (no writes)
                        const rows = await svc_planSettingsChanges(payload);
                        DL(
                            `settings-presets.js | openSettingsPresetManager(): preview rows=${rows.length}`
                        );

                        // Open report window
                        ui_openPresetPreview(rows, selected);
                    } catch (err) {
                        DL(3, "settings-presets.js | preview failed", err);
                        ui.notifications.error(
                            LT.errors.failedOpenPreview?.() ??
                                "Failed to open preview."
                        );
                    }
                    return;
                }

                // RENAME -> rename selected preset only (NO saving current settings)
                if (action === "rename") {
                    if (!selected) {
                        ui.notifications.warn(`${LT.selectSettingsPreset()}.`);
                        return;
                    }

                    const all =
                        foundry.utils.duplicate(svc_getSettingsPresets()) || {};

                    // Resolve the real stored key (case-insensitive match)
                    const oldKey =
                        hlp_findExistingSettingsPresetKey(selected) ?? selected;
                    const oldPreset = all[oldKey];
                    if (!oldPreset) {
                        ui.notifications.warn(`${LT.selectSettingsPreset()}.`);
                        return;
                    }

                    let attemptName = await ui_promptRenamePreset(oldKey);
                    if (!attemptName) return;

                    let finalKey = null;

                    while (true) {
                        const wanted = String(attemptName).trim();
                        if (!wanted) return;

                        const existingKey =
                            hlp_findExistingSettingsPresetKey(wanted);

                        // Accept if no conflict, or it's the same preset (including casing change)
                        if (!existingKey || existingKey === oldKey) {
                            finalKey = wanted;
                            break;
                        }

                        // Conflict with another preset
                        const choice = await svc_askSettingsPresetConflict(
                            existingKey
                        );
                        if (choice === "cancel") return;

                        if (choice === "overwrite") {
                            // Use the existing key (preserve stored casing)
                            finalKey = existingKey;
                            break;
                        }

                        // Rename again
                        attemptName = await ui_promptRenamePreset(wanted);
                        if (!attemptName) return;
                    }

                    if (!finalKey) return;

                    // Apply rename / overwrite
                    all[finalKey] = oldPreset;
                    if (oldKey !== finalKey) delete all[oldKey];

                    await svc_setSettingsPresets(all);

                    // Follow the rename if this preset was the drift baseline
                    await svc_retargetSettingsBaseline(oldKey, finalKey);

                    ui.notifications.info(
                        `${LT.renameSettingPreset()}: "${oldKey}" -> "${finalKey}".`
                    );

                    // Refresh list
                    rerender();
                    return;
                }

                // DELETE -> delete the selected preset after confirmation
                if (action === "delete") {
                    if (!selected)
                        return ui.notifications.warn(
                            `${LT.errors.selectSettingPresetDelete()}.`
                        );
                    const ok = await foundry.applications.api.DialogV2.confirm({
                        window: { title: LT.titleDelSettingsPreset() },
                        content: `<p>${LT.promptDelSettingsPreset({
                            name: hlp_esc(selected),
                        })}?</p>`,
                        ok: { label: LT.buttons.delete() },
                    });
                    if (!ok) return;

                    const all = svc_getSettingsPresets();
                    delete all[selected];
                    await svc_setSettingsPresets(all);

                    // Drop the drift baseline if it pointed at the deleted preset
                    const bl = (game.settings.get(BBMM_ID, "bbmmFlags") ?? {})[DRIFT_BASELINE_KEY];
                    if (bl?.presetKey === selected) await svc_clearSettingsBaseline();

                    ui.notifications.info(
                        `${LT.deletedSettingsPreset({ name: selected })}.`
                    );

                    // Refresh list
                    rerender();
                    return;
                }
            } catch (err) {
                // Log the real failure details
                DL(
                    3,
                    "settings-presets.js | openSettingsPresetManager(): action failed",
                    {
                        action,
                        name: err?.name,
                        message: err?.message,
                        stack: err?.stack,
                    }
                );
                ui.notifications.error(`${LT.errors.errorOccured()}.`);
            }
        });

    await rerender();
}

/* Player Settings Preset Manager ======================================
	Player-only counterpart of openSettingsPresetManager(). Reads/writes the
	user-scoped store via the svc_*PlayerSettingsPresets functions only. No GM
	branching, no hidden-settings warning, apply is ungated (it only ever
	touches the player's own client/user settings).
======================================================================= */
// Toolbox pane: player settings preset manager
export async function mountSettingsPresetPlayer(container) {
    const root = container;
    let _index = {};

    const rerender = async () => {
        await svc_loadPlayerSettingsPresets();

        // Build list from user-scoped preset map
        const map = svc_getPlayerSettingsPresets();
    const list = [];

    for (const [name, preset] of Object.entries(map)) {
        if (!name) continue;
        list.push({
            id: name,
            name,
            preset: preset && typeof preset === "object" ? preset : {},
        });
    }

    // Sort alphabetically
    list.sort((a, b) => a.name.localeCompare(b.name));

    // Index for fast lookup on click actions
    const presetIndex = {};
    for (const p of list) presetIndex[p.id] = p;

    DL(
        "settings-presets.js | openPlayerSettingsPresetManager(): presets list built",
        {
            total: list.length,
        }
    );

    // table rows, one per preset with per-row action buttons
    const rows = list.length
        ? list.map((p) => {
            const fullName = hlp_esc(p.name);
            const displayName = p.name.length > 40
                ? hlp_esc(p.name.slice(0, 37)) + "..."
                : fullName;
            return `
            <tr style="border-bottom:1px solid rgba(255,255,255,.06);">
                <td data-action="pick-name" data-preset-id="${hlp_esc(p.id)}" title="${fullName} (${hlp_esc(LT.clickNameToFill())})" style="padding:.25rem .5rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;">${displayName}</td>
                <td style="padding:.25rem .5rem;">
                    <div style="display:flex;gap:.25rem;justify-content:flex-end;flex-wrap:wrap;">
                        <button type="button" data-action="load"    data-preset-id="${hlp_esc(p.id)}">${LT.buttons.load()}</button>
                        <button type="button" data-action="preview" data-preset-id="${hlp_esc(p.id)}">${LT.buttons.preview()}</button>
                        <button type="button" data-action="update"  data-preset-id="${hlp_esc(p.id)}">${LT.buttons.update()}</button>
                        <button type="button" data-action="rename"  data-preset-id="${hlp_esc(p.id)}">${LT.errors.rename()}</button>
                        <button type="button" data-action="delete"  data-preset-id="${hlp_esc(p.id)}">${LT.buttons.delete()}</button>
                    </div>
                </td>
            </tr>
        `;
        }).join("")
        : `<tr><td colspan="2" style="text-align:center;font-style:italic;padding:.5rem;">${LT.lockPresets.noPresets?.() ?? "No presets saved."}</td></tr>`;

    // content markup: save section at top, scrollable list below
    const content = `
        <section class="bbmm-preset-manager-root" style="width:100%;display:flex;flex-direction:column;gap:.75rem;">
            <p style="margin:0;">${LT.presetSaveCurrentSettings()}:</p>
            <div style="display:flex;gap:.5rem;align-items:center;">
                <input name="newName" type="text" placeholder="${LT.newSettingPresetName()}…" style="flex:1;">
                <button type="button" data-action="save-current">${LT.buttons.saveCurrentSettings()}</button>
            </div>
            <div style="display:flex;gap:.75rem;align-items:center;flex-wrap:wrap;">
                <label><input type="checkbox" name="includeDisabled" checked> ${LT.incDisabledModules()}</label>
                <label><input type="checkbox" name="includeHidden"> ${LT.includeHidden()}</label>
            </div>
            <div style="font-size:.85em;color:var(--color-text-light-7);">${LT.noteSaveBeforeLoad()}.</div>
            <div style="overflow-y:auto;max-height:210px;">
                <table style="width:100%;border-collapse:collapse;">
                    <thead style="position:sticky;top:0;background:var(--color-bg,#1a1a1a);z-index:1;">
                        <tr style="border-bottom:1px solid var(--color-border-dark-5);">
                            <th style="text-align:left;padding:.25rem .5rem;">${LT.savedSettingsPresets()}</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </section>
    `;

        container.innerHTML = content;
        _index = presetIndex;
    };

    // Single delegated click handler for all actions (bound once).
    container.addEventListener("click", async (ev) => {
            // Left-click a preset name to fill the save field, so Save Current overwrites that preset
            const nameCell = ev.target?.closest?.('[data-action="pick-name"]');
            if (nameCell) {
                const id = nameCell.dataset.presetId ?? "";
                const p = id ? _index[id] : null;
                const input = root.querySelector('input[name="newName"]');
                if (p && input) {
                    input.value = p.name;
                    input.focus();
                }
                return;
            }

            const btn = ev.target;
            if (!(btn instanceof HTMLButtonElement)) return;
            const action = btn.dataset.action || "";
            if (
                ![
                    "save-current",
                    "load",
                    "update",
                    "rename",
                    "delete",
                    "preview",
                ].includes(action)
            )
                return;

            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();

            const txt = root.querySelector('input[name="newName"]');
            const chk = root.querySelector('input[name="includeDisabled"]');

            const selected = btn.dataset.presetId ?? "";
            const newName = txt ? String(txt.value ?? "").trim() : "";
            const includeDisabled = !!(chk && chk.checked);

            DL(
                `settings-presets.js | openPlayerSettingsPresetManager(): \naction = ${action} \nselected = ${selected} \nnewName = ${newName} \nincludeDisabled = ${includeDisabled}`
            );

            // Read "include hidden" request (no GM warning for the player manager)
            const chkHidden = root.querySelector('input[name="includeHidden"]');
            const includeHiddenFinal = !!(chkHidden && chkHidden.checked);

            // Guard: name required for save-current
            if (action === "save-current" && !newName) {
                ui.notifications.warn(`${LT.promptNameSettingsPreset()}.`);
                return;
            }

            try {
                // SAVE CURRENT -> collect current settings and save as new preset
                if (action === "save-current") {
                    const payload = await svc_collectAllModuleSettings({
                        includeDisabled,
                        includeHidden: includeHiddenFinal,
                    });
                    hlp_schemaCorrectNonPlainTypes(payload);

                    const res = await svc_savePlayerSettingsPreset(
                        `${newName}`,
                        payload
                    );
                    if (res?.status !== "saved") return;

                    ui.notifications.info(
                        `${LT.savedSettingsPreset({ name: res.name })}.`
                    );

                    rerender();
                    return;
                }

                // UPDATE -> collect current settings and overwrite selected preset
                if (action === "update") {
                    if (!selected) {
                        ui.notifications.warn(`${LT.selectSettingsPreset()}.`);
                        return;
                    }

                    const payload = await svc_collectAllModuleSettings({
                        includeDisabled,
                        includeHidden: includeHiddenFinal,
                    });
                    hlp_schemaCorrectNonPlainTypes(payload);

                    const res = await svc_savePlayerSettingsPreset(
                        `${selected}`,
                        payload
                    );
                    if (res?.status !== "saved") return;

                    ui.notifications.info(
                        `${LT.updatedSettingsPreset({ name: selected })}.`
                    );

                    rerender();
                    return;
                }

                // LOAD -> apply the selected preset to current settings
                if (action === "load") {
                    if (!selected)
                        return ui.notifications.warn(
                            `${LT.selectSettingsPresetLoad()}.`
                        );
                    const picked = _index[selected];
                    const preset = picked?.preset;
                    if (!preset) return;

                    const skippedMissing = [];

                    const ok = await foundry.applications.api.DialogV2.confirm({
                        window: { title: LT.titleApplySettingsPreset() },
                        content: `<p>${LT.titleApplySettingsPreset()} <b>${hlp_esc(
                            selected
                        )}</b>?</p>`,
                        ok: { label: LT.buttons.apply() },
                        modal: true,
                    });
                    if (!ok) return;

                    let payload = preset;

                    const flat = Array.isArray(preset?.items)
                        ? preset.items
                        : Array.isArray(preset?.entries)
                        ? preset.entries
                        : null;

                    if (!preset?.type && flat) {
                        const out = {
                            type: "bbmm-settings",
                            created: new Date().toISOString(),
                            world: {},
                            client: {},
                            user: {},
                        };

                        for (const e of flat) {
                            if (
                                !e ||
                                typeof e.namespace !== "string" ||
                                typeof e.key !== "string"
                            )
                                continue;

                            if (!hlp_isRegisteredSetting(e.namespace, e.key)) {
                                skippedMissing.push(`${e.namespace}.${e.key}`);
                                continue;
                            }

                            const scope =
                                e.scope === "world"
                                    ? "world"
                                    : e.scope === "user"
                                    ? "user"
                                    : "client";
                            out[scope][e.namespace] ??= {};
                            out[scope][e.namespace][e.key] = e.value;
                        }

                        payload = out;
                    }

                    // Safety: ignore accidental nested world wrappers
                    if (payload?.type === "bbmm-settings") {
                        const stripWorldNameNest = (bucket) => {
                            const keys = Object.keys(bucket || {});
                            if (keys.length === 1) {
                                const k = keys[0];
                                const maybe = bucket[k];
                                if (
                                    maybe &&
                                    typeof maybe === "object" &&
                                    Object.values(maybe).every(
                                        (v) => v && typeof v === "object"
                                    )
                                ) {
                                    return maybe;
                                }
                            }
                            return bucket;
                        };
                        payload.world = stripWorldNameNest(payload.world);
                        payload.client = stripWorldNameNest(payload.client);
                        payload.user = stripWorldNameNest(payload.user);
                    }

                    if (skippedMissing.length) {
                        ui.notifications?.warn(
                            `${LT.skippedSettingsApply({
                                count: skippedMissing.length,
                            })}.`
                        );
                    }

                    // Apply (world-scope entries are skipped inside svc_applySettingsExport for non-GM)
                    await svc_applySettingsExport(payload);
                    return;
                }

                // PREVIEW -> diff of what would change if we loaded the selected preset
                if (action === "preview") {
                    if (!selected)
                        return ui.notifications.warn(
                            `${LT.selectSettingsPresetLoad()}.`
                        );
                    const preset = svc_getPlayerSettingsPresets()[selected];
                    if (!preset) return;

                    try {
                        let payload = preset;
                        const flat = Array.isArray(preset?.items)
                            ? preset.items
                            : Array.isArray(preset?.entries)
                            ? preset.entries
                            : null;

                        if (!preset?.type && flat) {
                            const out = {
                                type: "bbmm-settings",
                                created: new Date().toISOString(),
                                world: {},
                                client: {},
                                user: {},
                            };
                            for (const e of flat) {
                                if (
                                    !e ||
                                    typeof e.namespace !== "string" ||
                                    typeof e.key !== "string"
                                )
                                    continue;

                                if (
                                    !hlp_isRegisteredSetting(e.namespace, e.key)
                                )
                                    continue;

                                const scope =
                                    e.scope === "world"
                                        ? "world"
                                        : e.scope === "user"
                                        ? "user"
                                        : "client";
                                out[scope][e.namespace] ??= {};
                                out[scope][e.namespace][e.key] = e.value;
                            }
                            payload = out;
                        }

                        const rows = await svc_planSettingsChanges(payload);
                        ui_openPresetPreview(rows, selected);
                    } catch (err) {
                        DL(3, "settings-presets.js | player preview failed", err);
                        ui.notifications.error(
                            LT.errors.failedOpenPreview?.() ??
                                "Failed to open preview."
                        );
                    }
                    return;
                }

                // RENAME -> rename selected preset only
                if (action === "rename") {
                    if (!selected) {
                        ui.notifications.warn(`${LT.selectSettingsPreset()}.`);
                        return;
                    }

                    const all =
                        foundry.utils.duplicate(svc_getPlayerSettingsPresets()) || {};

                    const oldKey =
                        hlp_findExistingSettingsPresetKey(selected, all) ?? selected;
                    const oldPreset = all[oldKey];
                    if (!oldPreset) {
                        ui.notifications.warn(`${LT.selectSettingsPreset()}.`);
                        return;
                    }

                    let attemptName = await ui_promptRenamePreset(oldKey);
                    if (!attemptName) return;

                    let finalKey = null;

                    while (true) {
                        const wanted = String(attemptName).trim();
                        if (!wanted) return;

                        const existingKey =
                            hlp_findExistingSettingsPresetKey(wanted, all);

                        if (!existingKey || existingKey === oldKey) {
                            finalKey = wanted;
                            break;
                        }

                        const choice = await svc_askSettingsPresetConflict(
                            existingKey
                        );
                        if (choice === "cancel") return;

                        if (choice === "overwrite") {
                            finalKey = existingKey;
                            break;
                        }

                        attemptName = await ui_promptRenamePreset(wanted);
                        if (!attemptName) return;
                    }

                    if (!finalKey) return;

                    all[finalKey] = oldPreset;
                    if (oldKey !== finalKey) delete all[oldKey];

                    await svc_setPlayerSettingsPresets(all);

                    ui.notifications.info(
                        `${LT.renameSettingPreset()}: "${oldKey}" -> "${finalKey}".`
                    );

                    rerender();
                    return;
                }

                // DELETE -> delete the selected preset after confirmation
                if (action === "delete") {
                    if (!selected)
                        return ui.notifications.warn(
                            `${LT.errors.selectSettingPresetDelete()}.`
                        );
                    const ok = await foundry.applications.api.DialogV2.confirm({
                        window: { title: LT.titleDelSettingsPreset() },
                        content: `<p>${LT.promptDelSettingsPreset({
                            name: hlp_esc(selected),
                        })}?</p>`,
                        ok: { label: LT.buttons.delete() },
                    });
                    if (!ok) return;

                    const all = svc_getPlayerSettingsPresets();
                    delete all[selected];
                    await svc_setPlayerSettingsPresets(all);
                    ui.notifications.info(
                        `${LT.deletedSettingsPreset({ name: selected })}.`
                    );

                    rerender();
                    return;
                }
            } catch (err) {
                DL(
                    3,
                    "settings-presets.js | openPlayerSettingsPresetManager(): action failed",
                    {
                        action,
                        name: err?.name,
                        message: err?.message,
                        stack: err?.stack,
                    }
                );
                ui.notifications.error(`${LT.errors.errorOccured()}.`);
            }
        });

    await rerender();
}

/* =============================================================================
	Role-aware Settings Preset Manager: one toolbox tab, GM or player content.
	openSettingsPresetManager() / openPlayerSettingsPresetManager() both deep-link
	to it; mount() branches on isGM.
============================================================================= */

export async function openSettingsPresetManager() {
    globalThis.bbmm?.openBBMMToolbox?.({ tool: "settingsPresets" });
}

export async function openPlayerSettingsPresetManager() {
    globalThis.bbmm?.openBBMMToolbox?.({ tool: "settingsPresets" });
}

async function mountSettingsPresets(container) {
    if (game.user.isGM) return mountSettingsPresetGM(container);
    return mountSettingsPresetPlayer(container);
}

globalThis.bbmm ??= {};
globalThis.bbmm.toolboxTools ??= [];
globalThis.bbmm.toolboxTools.push({
    id: "settingsPresets",
    icon: "fa-solid fa-sliders",
    label: () => LT.toolbox.tabSettingsPresets(),
    visible: () => true,
    group: null,
    mount: async (container) => { await mountSettingsPresets(container); }
});

/* ==========================================================================
	{SETTINGS DRIFT DETECTION}
	The baseline pointer lives in bbmmFlags.settingsBaseline (world scope, so it
	survives a client cache clear), GM-only. It is stamped whenever the GM saves,
	updates, or loads a preset, and cleared if that preset is deleted. On ready the
	GM's current settings are diffed against the baseline preset (bounded to the
	preset's own entries), and a drift alert is shown if anything changed. BBMM
	never enforces settings on the GM, so this is a passive nudge, never an
	auto-apply. See _plans/bbmm-settings-drift-detection.md.
========================================================================== */

const DRIFT_BASELINE_KEY = "settingsBaseline";
// Suppression lives in bbmmFlags so it survives reloads:
//   driftSnoozeUntil  - "Remind Me": serverTime ms to stay quiet until (next day)
//   driftIgnore       - "Ignore": { stamp, keys[] } - suppress only these "ns.key"
//                        settings for the baseline named by stamp. A new save/load
//                        re-stamps the baseline, so ignored settings resume on their own.

// Merge one key into the world-scoped bbmmFlags bag (undefined value removes it).
async function svc_mergeBbmmFlag(key, value) {
	const current = foundry.utils.duplicate(game.settings.get(BBMM_ID, "bbmmFlags") ?? {});
	if (value === undefined) delete current[key];
	else current[key] = value;
	await game.settings.set(BBMM_ID, "bbmmFlags", current);
}

// Record which preset is the drift baseline.
async function svc_stampSettingsBaseline(presetKey) {
	if (!game.user.isGM || !presetKey) return;
	try {
		await svc_mergeBbmmFlag(DRIFT_BASELINE_KEY, {
			presetKey,
			presetName: presetKey,
			stampedAt: new Date().toISOString()
		});
		// A fresh baseline clears both suppressors so drift against it is reported again.
		await svc_mergeBbmmFlag("driftSnoozeUntil", undefined);
		await svc_mergeBbmmFlag("driftIgnore", undefined);
		DL(`settings-presets.js | settings drift baseline stamped: "${presetKey}"`);
	} catch (err) {
		DL(2, "settings-presets.js | svc_stampSettingsBaseline() failed", err);
	}
}

// Forget the baseline (its preset was deleted).
async function svc_clearSettingsBaseline() {
	if (!game.user.isGM) return;
	try {
		const flags = game.settings.get(BBMM_ID, "bbmmFlags") ?? {};
		if (flags[DRIFT_BASELINE_KEY] == null) return;
		await svc_mergeBbmmFlag(DRIFT_BASELINE_KEY, undefined);
		DL("settings-presets.js | settings drift baseline cleared");
	} catch (err) {
		DL(2, "settings-presets.js | svc_clearSettingsBaseline() failed", err);
	}
}

// Follow a rename: if the renamed preset was the baseline, point at the new key.
async function svc_retargetSettingsBaseline(oldKey, newKey) {
	if (!game.user.isGM || oldKey === newKey) return;
	const flags = game.settings.get(BBMM_ID, "bbmmFlags") ?? {};
	if (flags[DRIFT_BASELINE_KEY]?.presetKey === oldKey) await svc_stampSettingsBaseline(newKey);
}

// On ready (GM, feature enabled): diff current settings vs the baseline preset.
async function svc_runSettingsDriftCheck() {
	try {
		if (!game.user.isGM) return;
		if (!game.settings.get(BBMM_ID, "settingsDriftCheck")) return;

		const flags = game.settings.get(BBMM_ID, "bbmmFlags") ?? {};

		// Remind Me: stay quiet until the snooze (next day, server time) has passed.
		if (flags.driftSnoozeUntil && game.time.serverTime < flags.driftSnoozeUntil) return;

		const baseline = flags[DRIFT_BASELINE_KEY];
		if (!baseline?.presetKey) { await svc_maybePromptDriftOnboarding(flags); return; }	// nothing stamped yet

		const preset = svc_getSettingsPresets()?.[baseline.presetKey];
		if (!preset) { await svc_clearSettingsBaseline(); return; }	// baselined preset gone

		const env = hlp_presetToEnvelope(preset);
		let rows = await svc_planSettingsChanges(env);

		// Drop a locked setting from the alert ONLY when the lock is the reason it
		// differs from the preset, i.e. the live value equals the lock's enforced
		// value. That is un-resolvable phantom drift (the lock keeps re-applying its
		// value). A value changed away from BOTH the lock and the preset is genuine
		// drift and still alerts. svc_planSettingsChanges is left intact so the manual
		// preview still shows every difference.
		const lockMap = game.settings.get(BBMM_ID, "userSettingSync") || {};
		const lockEnforced = [];
		rows = rows.filter((r) => {
			const lock = lockMap[`${r.ns}.${r.key}`];
			if (!lock) return true;	// not locked -> real drift
			let lockVal;
			try { lockVal = hlp_toJsonSafe(lock.value); } catch { lockVal = lock.value; }
			if (hlp_valuesEqual(r.current, lockVal)) { lockEnforced.push(`${r.ns}.${r.key}`); return false; }
			return true;	// diverged from the lock too -> genuine drift
		});
		if (lockEnforced.length) DL(`settings-presets.js | drift check skipped ${lockEnforced.length} lock-enforced setting(s): ${lockEnforced.join(", ")}`);

		// Ignore: drop only the specific settings the GM chose to ignore for this
		// baseline. Settings not on the list (including ones that drift later) still
		// alert. The list is cleared when the baseline is re-stamped by a save/load.
		const ign = flags.driftIgnore;
		if (ign && ign.stamp === baseline.stampedAt && Array.isArray(ign.keys) && ign.keys.length) {
			const ignSet = new Set(ign.keys);
			const before = rows.length;
			rows = rows.filter((r) => !ignSet.has(`${r.ns}.${r.key}`));
			if (rows.length !== before) DL(`settings-presets.js | drift check skipped ${before - rows.length} ignored setting(s)`);
		}

		if (!rows?.length) return;	// no drift

		DL(`settings-presets.js | settings drift detected vs "${baseline.presetKey}" (${rows.length} change(s)): ${rows.map((r) => `${r.ns}.${r.key}`).join(", ")}`);
		ui_showSettingsDriftAlert(baseline, rows, preset);
	} catch (err) {
		DL(2, "settings-presets.js | svc_runSettingsDriftCheck() failed", err);
	}
}

// First-run nudge when no baseline exists yet: invite the GM to save/load a preset
// so the feature has something to compare against. Shown once, then latched.
async function svc_maybePromptDriftOnboarding(flags) {
	if (flags.driftOnboardPrompted) return;	// already shown once
	await svc_mergeBbmmFlag("driftOnboardPrompted", true);	// latch now, regardless of choice
	try {
		new foundry.applications.api.DialogV2({
			window: { title: LT.drift.title(), icon: "fas fa-circle-info" },
			position: { width: 480 },
			content: `<p>${LT.drift.onboardBody()}</p>`,
			buttons: [
				{ action: "manager", label: LT.drift.btnManager(), default: true,
					callback: () => { try { openSettingsPresetManager(); } catch (e) { DL(2, "drift onboard open manager failed", e); } } },
				{ action: "later", label: LT.drift.btnLater(), callback: () => {} }
			],
			submit: () => {},
			rejectClose: () => {}
		}).render(true);
	} catch (err) {
		DL(2, "settings-presets.js | svc_maybePromptDriftOnboarding() failed", err);
	}
}

// The drift alert. Actions live in the content (not the footer) so Review / Open
// Presets / Why can open their windows without closing this one. Remind Me snoozes until
// the next day; Ignore stays quiet for this baseline until the next save/load. Neither
// disables the feature. Reload/update/save-new are done from the preset manager (Open
// Presets), per the guidance text.
function ui_showSettingsDriftAlert(baseline, rows, preset) {
	const name = baseline.presetName || baseline.presetKey;
	const counts = { world: 0, client: 0, user: 0 };
	for (const r of rows) counts[r.scope] = (counts[r.scope] ?? 0) + 1;

	const summary = LT.drift.summary({
		name: hlp_esc(name),
		count: rows.length,
		world: counts.world, client: counts.client, user: counts.user
	});
	const showWhy = !!BBMM_DRIFT_HELP_UUID;

	const content = `
		<div style="display:flex;flex-direction:column;gap:.75rem;">
			<p style="margin:0;">${summary}</p>
			<div style="display:flex;flex-direction:column;gap:.4rem;">
				<div style="display:flex;gap:.4rem;">
					<button type="button" data-drift="review" style="flex:1;"><i class="fas fa-list"></i> ${LT.drift.btnReview()}</button>
					<button type="button" data-drift="manager" style="flex:1;"><i class="fas fa-folder-open"></i> ${LT.drift.btnManager()}</button>
				</div>
				<div style="display:flex;gap:.4rem;">
					<button type="button" data-drift="remind" style="flex:1;"><i class="fas fa-clock"></i> ${LT.drift.btnRemind()}</button>
					<button type="button" data-drift="ignore" style="flex:1;"><i class="fas fa-bell-slash"></i> ${LT.drift.btnIgnore()}</button>
					${showWhy ? `<button type="button" data-drift="why" style="flex:1;"><i class="fas fa-circle-question"></i> ${LT.drift.btnWhy()}</button>` : ""}
				</div>
			</div>
		</div>`;

	const hookId = Hooks.on("renderDialogV2", (app) => {
		if (app.id !== "bbmm-drift-alert") return;
		Hooks.off("renderDialogV2", hookId);

		// Hide the required footer button; the window X closes the alert. Our actions
		// live in the content so Review/Open/Why can open without closing this window.
		app.element.querySelectorAll(".form-footer, .dialog-buttons")
			.forEach((el) => el.style.setProperty("display", "none", "important"));

		app.element.addEventListener("click", async (e) => {
			const btn = e.target.closest("button[data-drift]");
			if (!btn) return;
			e.preventDefault();
			const act = btn.dataset.drift;
			try {
				if (act === "review") { ui_openPresetPreview(rows, name); return; }			// keep alert open
				if (act === "manager") { openSettingsPresetManager(); return; }				// keep alert open
				if (act === "why") { hlp_openManualByUuid(BBMM_DRIFT_HELP_UUID); return; }	// keep alert open
				if (act === "remind") {
					// Snooze until the start of the next day (server time).
					const d = new Date(game.time.serverTime);
					d.setHours(24, 0, 0, 0);
					await svc_mergeBbmmFlag("driftSnoozeUntil", d.getTime());
					await app.close();
					return;
				}
				if (act === "ignore") {
					// Ignore only the settings currently shown. Merge with anything already
					// ignored for this baseline so a second Ignore doesn't drop the first set.
					// A later save/load re-stamps the baseline and clears the list.
					const stamp = baseline.stampedAt ?? new Date().toISOString();
					const flags = game.settings.get(BBMM_ID, "bbmmFlags") ?? {};
					const prev = (flags.driftIgnore?.stamp === stamp && Array.isArray(flags.driftIgnore?.keys)) ? flags.driftIgnore.keys : [];
					const keys = [...new Set([...prev, ...rows.map((r) => `${r.ns}.${r.key}`)])];
					await svc_mergeBbmmFlag("driftIgnore", { stamp, keys });
					ui.notifications.info(LT.drift.ignored());
					await app.close();
					return;
				}
			} catch (err) { DL(2, "settings-presets.js | drift alert action failed", { act, err }); }
		});
	});

	new foundry.applications.api.DialogV2({
		id: "bbmm-drift-alert",
		window: { title: LT.drift.title(), icon: "fas fa-triangle-exclamation" },
		position: { width: 500 },
		content,
		buttons: [{ action: "close", label: LT.buttons.close?.() ?? "Close", default: true }],
		submit: () => "close"
	}).render(true);
}

Hooks.once("ready", async () => {
    await (globalThis.bbmm?._dataFilesReady ?? Promise.resolve());
    const mod = game.modules.get(BBMM_ID);
    if (!mod) return;
    mod.api ??= {};
    mod.api.openSettingsPresetManager = openSettingsPresetManager;
    mod.api.openPlayerSettingsPresetManager = openPlayerSettingsPresetManager;
    mod.api.loadSettingsPresets = svc_loadSettingsPresets;
    mod.api.openPresetInspector = openPresetInspector;
    mod.api.runSettingsDriftCheck = svc_runSettingsDriftCheck;	// manual trigger for testing

    // Public namespace so macros can open the player manager
    globalThis.bbmm ??= {};
    Object.assign(globalThis.bbmm, { openPlayerSettingsPresetManager });

    // GM-only: players should not be writing to module persistent storage
    if (!game.user.isGM) return;

    try {
        // Load from storage if present
        await svc_loadSettingsPresets();

        DL("settings-presets.js | ready: settings presets loaded");

        // Warn if current settings have drifted from the baseline preset
        await svc_runSettingsDriftCheck();
    } catch (err) {
        DL(
            3,
            "settings-presets.js | ready: settings presets loading failed",
            err
        );
    }
});

/* ==========================================================================
	Settings Preset Inspector
========================================================================== */

// Convert various preset formats into flat list of items
function toPresetItems(preset) {
	if (Array.isArray(preset?.items)) return preset.items;
	if (Array.isArray(preset?.entries)) return preset.entries;

	const out = [];
	const isPlain = (o) => !!o && typeof o === "object" && !Array.isArray(o);

	function addScope(scopeName, scopeData) {
		if (!scopeData) return;

		if (Array.isArray(scopeData)) { out.push(...scopeData); return; }
		if (Array.isArray(scopeData?.entries)) { out.push(...scopeData.entries); return; }

		if (isPlain(scopeData)) {
			for (const [ns, nsData] of Object.entries(scopeData)) {
				if (isPlain(nsData)) {
					for (const [key, value] of Object.entries(nsData)) {
						const reg = game.settings.settings.get(`${ns}.${key}`);
						const isConfig = reg ? (reg.config !== false) : true;
						out.push({
							namespace: String(ns),
							key: String(key),
							value,
							scope: scopeName,
							config: isConfig
						});
					}
				} else {
					out.push({
						namespace: "",
						key: String(ns),
						value: nsData,
						scope: scopeName,
						config: true
					});
				}
			}
		}
	}

	addScope("world", preset?.world);
	addScope("client", preset?.client);
	addScope("user", preset?.user);

	return out;
}

// Retrieve all user-defined settings presets (persistent storage JSON)
async function getAllSettingsPresets() {
	const url = foundry.utils.getRoute("bbmm-data/settings-presets.json");

	try {
		const res = await fetch(url, { cache: "no-store" });

		// Missing file is valid on first run
		if (res.status === 404) {
			DL("settings-presets.js | getAllSettingsPresets(): settings-presets.json not found (404), returning empty object");
			return {};
		}

		if (!res.ok) {
			DL(2, "settings-presets.js | getAllSettingsPresets(): fetch failed", { url, status: res.status, statusText: res.statusText });
			return {};
		}

		const data = await res.json();
		if (!data || typeof data !== "object") return {};

		return data;
	} catch (err) {
		DL(2, "settings-presets.js | getAllSettingsPresets(): fetch threw, returning empty object", { url, err });
		return {};
	}
}

class BBMMPresetInspector extends foundry.applications.api.ApplicationV2 {
	constructor({ name, items }) {
		// sanitize name for DOM id, invalid chars (', space, etc.) break the #id CSS selectors and kill scrolling
		const safeId = `bbmm-preset-inspector-${String(name ?? "").replace(/[^a-zA-Z0-9_-]/g, "-")}`;
		super({
			id: safeId,
			window: {title: LT.macro.inspectSettingsPresetName({name})},
			width: 1200,
			height: 600,
			resizable: true
		});
		this.presetName = name;
		this.itemsAll = Array.isArray(items) ? items : [];
		this.filter = "";
		this.sortKey = "ns";
		this.sortDir = "asc";
		this._expanded = new Set();

		this._minW = 500;
		this._maxW = 1200;
		this._minH = 400;
		this._maxH = 700;
	}

	_prepareRows() {
		const q = String(this.filter ?? "").trim().toLowerCase();
		const rows = this.itemsAll.map(e => ({
			ns: e.namespace ?? "",
			key: e.key ?? "",
			scope: e.scope ?? "",
			visible: e.config ? "visible" : "hidden",
			preview: toPreview(e.value),
			pretty: toPretty(e.value),
			_value: e.value
		}));

		const filtered = q
			? rows.filter(r =>
				r.ns.toLowerCase().includes(q) ||
				r.key.toLowerCase().includes(q) ||
				r.scope.toLowerCase().includes(q) ||
				r.visible.toLowerCase().includes(q) ||
				(r.preview ?? "").toLowerCase().includes(q))
			: rows;

		const dir = this.sortDir === "asc" ? 1 : -1;
		const cmp = (a, b) => String(a ?? "").localeCompare(String(b ?? ""));

		filtered.sort((a, b) => {
			if (this.sortKey === "ns") return (cmp(a.ns, b.ns) || cmp(a.key, b.key)) * dir;
			if (this.sortKey === "key") return (cmp(a.key, b.key) || cmp(a.ns, b.ns)) * dir;
			if (this.sortKey === "scope") return (cmp(a.scope, b.scope) || cmp(a.ns, b.ns)) * dir;
			if (this.sortKey === "visible") return (cmp(a.visible, b.visible) || cmp(a.ns, b.ns)) * dir;
			return 0;
		});

		this.rows = filtered;
	}

	_renderHeader() {
		const arrow = (k) => this.sortKey !== k ? "" : (this.sortDir === "asc" ? " ▲" : " ▼");
		return (
			`<div class="h c-ns sortable" data-sort="ns">${LT.macro.columnNamespace()}${arrow("ns")}</div>` +
			`<div class="h c-key sortable" data-sort="key">${LT.macro.key()}${arrow("key")}</div>` +
			`<div class="h c-scope sortable" data-sort="scope">${LT.macro.scope()}${arrow("scope")}</div>` +
			`<div class="h c-vis sortable" data-sort="visible">${LT.macro.visibility()}${arrow("visible")}</div>` +
			`<div class="h c-val">${LT.macro.value()}</div>`
		);
	}

	_renderRows() {
		return (this.rows ?? []).map(r => {
			const id = `${r.ns}::${r.key}`;
			const expanded = this._expanded.has(id);
			const pretty =hlp_esc(r.pretty);
			const preview =hlp_esc(r.preview);
			return `
				<div class="row${expanded ? " expanded" : ""}" data-id="${hlp_esc(id)}">
					<div class="c-ns" title="${hlp_esc(r.ns)}">${hlp_esc(r.ns)}</div>
					<div class="c-key" title="${hlp_esc(r.key)}">${hlp_esc(r.key)}</div>
					<div class="c-scope" title="${hlp_esc(r.scope)}">${hlp_esc(r.scope)}</div>
					<div class="c-vis" title="${hlp_esc(r.visible)}">${hlp_esc(r.visible)}</div>
					<div class="c-val">
						<div class="val-preview" title="${preview}">
							<code>${preview}</code>
						</div>
						<div class="val-expand">
							<div class="val-toolbar">
								<button type="button" class="btn-copy">${LT.macro.copy()}</button>
								<button type="button" class="btn-collapse">${LT.macro.collapse()}</button>
							</div>
							<pre class="val-pre">${pretty}</pre>
						</div>
					</div>
				</div>
			`;
		}).join("");
	}

	async _renderHTML() {
		this._prepareRows();

		const cols = "grid-template-columns: minmax(160px,1.1fr) minmax(200px,1.3fr) 0.6fr 0.7fr minmax(260px,1.8fr);";

		const css =
			`#${this.id} .window-content{display:flex;flex-direction:column;padding:.5rem !important}
			#${this.id} section.bbmm-preset-inspector{display:flex;flex:1 1 auto;min-height:0}
			.bbmm-inspector-root{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;gap:.5rem}
			.bbmm-toolbar{display:flex;gap:.5rem;align-items:center}
			.bbmm-toolbar input{flex:1}
			.bbmm-grid-head{display:grid;${cols}gap:0;border:1px solid var(--color-border,#444);border-radius:.5rem .5rem 0 0;background:var(--color-bg-header,#1e1e1e)}
			.bbmm-grid-head .h{padding:.35rem .5rem;border-bottom:1px solid #444;font-weight:600}
			.bbmm-grid-head .sortable{cursor:pointer;user-select:none}
			.bbmm-grid-body{display:block;flex:1 1 auto;min-height:0;max-height:100%;overflow:auto;border:1px solid var(--color-border,#444);border-top:0;border-radius:0 0 .5rem .5rem}
			.bbmm-grid-body .row{display:grid;${cols}gap:0;border-bottom:1px solid #333}
			.bbmm-grid-body .row>div{padding:.3rem .5rem;min-width:0}
			.bbmm-grid-body .c-val .val-preview{max-height:2.4em;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal}
			.bbmm-grid-body .c-val .val-preview code{white-space:pre-wrap;word-break:break-word}
			.bbmm-grid-body .c-val{cursor:pointer}
			.bbmm-grid-body .row .val-expand{display:none;grid-column:5 / 6;margin-top:.25rem;border-top:1px dotted #444;padding-top:.25rem}
			.bbmm-grid-body .row.expanded .val-expand{display:block}
			.bbmm-grid-body .val-toolbar{display:flex;gap:.5rem;margin-bottom:.25rem}
			.bbmm-grid-body .val-toolbar .btn-copy,.bbmm-grid-body .val-toolbar .btn-collapse{padding:.15rem .4rem;border:1px solid var(--color-border,#555);background:rgba(255,255,255,.05);border-radius:.35rem}
			.bbmm-grid-body .val-pre{max-height:40vh;overflow:auto;margin:0;background:rgba(255,255,255,.03);padding:.4rem;border-radius:.35rem}
			.bbmm-grid-body .row>div:not(.c-val){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`;

		const head =
			`<div class="bbmm-grid-head" id="bbmm-preset-head">` +
				this._renderHeader() +
			`</div>`;

		const body =
			`<div class="bbmm-grid-body" id="bbmm-preset-body">` +
				this._renderRows() +
			`</div>`;

		return (
			`<style>${css}</style>
			<div class="bbmm-inspector-root">
				<div class="bbmm-toolbar">
					<input id="bbmm-preset-filter" type="text" placeholder="${LT.macro.presetFilterPlaceholder()}" value="${hlp_esc(this.filter ?? "")}" />
					<span class="count">${LT.macro.showing()} <span id="bbmm-preset-count">${this.rows.length}</span> ${LT.macro.of()} ${this.itemsAll.length}</span>
				</div>
				${head}
				${body}
			</div>`
		);
	}

	async _replaceHTML(result, _options) {
		const contentRegion = this.element.querySelector(".window-content") || this.element;
		contentRegion.style.display = "flex";
		contentRegion.style.flexDirection = "column";
		contentRegion.style.height = "100%";
		contentRegion.style.minHeight = "0";

		try {
			const winEl = this.element;
			winEl.style.minWidth = "500px";
			winEl.style.maxWidth = "1200px";
			winEl.style.minHeight = "400px";
			winEl.style.maxHeight = "700px";
			winEl.style.overflow = "hidden";
			DL("settings-presets.js | BBMMPresetInspector: applied size clamps.");
		} catch (e) {
			DL(2, "settings-presets.js | BBMMPresetInspector: failed to apply size clamps", e);
		}

		contentRegion.innerHTML = result;
		this._root = contentRegion;

		if (this._delegated) {
			this._rerender();
			return;
		}
		this._delegated = true;

		const root = this._root;

		root.addEventListener("click", (ev) => {
			const h = ev.target.closest?.(".bbmm-grid-head .sortable");
			if (!h) return;
			const k = h.dataset.sort;
			if (!k) return;
			if (this.sortKey === k) this.sortDir = (this.sortDir === "asc" ? "desc" : "asc");
			else { this.sortKey = k; this.sortDir = "asc"; }
			this._prepareRows();
			this._rerender();
		});

		root.addEventListener("click", async (ev) => {
			const copyBtn = ev.target.closest?.(".btn-copy");
			if (copyBtn) {
				const row = copyBtn.closest?.(".row");
				if (!row) return;
				const pre = row.querySelector?.(".val-pre");
				let txt = pre?.textContent ?? "";
				if (!txt) {
					const id = row.getAttribute("data-id") || "";
					const [ns, key] = id.split("::");
					const r = (this.rows || []).find(rr => rr.ns === ns && rr.key === key);
					txt = r ? toPretty(r._value) : "";
					if (pre) pre.textContent = txt;
				}
				const api = game.modules.get(BBMM_ID)?.api;
				await (api?.copyPlainText ? api.copyPlainText(txt) : copyPlainText(txt));
				return;
			}
			const collapseBtn = ev.target.closest?.(".btn-collapse");
			if (collapseBtn) {
				const row = collapseBtn.closest?.(".row");
				if (!row) return;
				row.classList.remove("expanded");
				return;
			}
			const valCell = ev.target.closest?.(".c-val");
			if (!valCell) return;
			const row = valCell.closest?.(".row");
			if (!row) return;
			const id = row.getAttribute("data-id") || "";
			if (row.classList.contains("expanded")) {
				row.classList.remove("expanded");
				this._expanded.delete(id);
			} else {
				row.classList.add("expanded");
				this._expanded.add(id);
			}
		});

		let _debTimer = null;
		const inputEl = root.querySelector("#bbmm-preset-filter");
		inputEl?.addEventListener("input", (ev) => {
			const val = ev.currentTarget.value ?? "";
			clearTimeout(_debTimer);
			_debTimer = setTimeout(() => {
				this.filter = val;
				this._prepareRows();
				this._rerender();
			}, 150);
		}, { passive: true });

		try { this.setPosition({ height: "auto", left: null, top: null }); } catch {}
	}

	_rerender() {
		const root = this._root;
		if (!root) return;
		const head = root.querySelector("#bbmm-preset-head");
		const body = root.querySelector("#bbmm-preset-body");
		const count = root.querySelector("#bbmm-preset-count");
		if (head) head.innerHTML = this._renderHeader();
		if (body) body.innerHTML = this._renderRows();
		if (count) count.textContent = String(this.rows.length);
	}
}

export async function openPresetInspector() {
	try {
		const presetsRoot = await getAllSettingsPresets();

		// Support both schemas:
		// 1) New: { worlds: { [worldId]: { [presetName]: presetObj } } }
		// 2) Old: { [presetName]: presetObj }
		const worlds = (presetsRoot?.worlds && typeof presetsRoot.worlds === "object")
			? presetsRoot.worlds
			: null;

		/** @type {Array<{ id: string, name: string, displayName: string, worldId: string, preset: object, isCurrentWorld: boolean }>} */
		const list = [];

		const currentWorldId = game.world?.id || "unknownWorld";

		if (worlds) {
			for (const [worldId, presetsObj] of Object.entries(worlds)) {
				if (!presetsObj || typeof presetsObj !== "object") continue;

				for (const [name, preset] of Object.entries(presetsObj)) {
					list.push({
						id: `${worldId}::${name}`,
						name,
						displayName: name, // possibly updated below
						worldId,
						preset: (preset && typeof preset === "object") ? preset : {},
						isCurrentWorld: worldId === currentWorldId
					});
				}
			}
		} else {
			// Flat legacy map
			for (const [name, preset] of Object.entries(presetsRoot || {})) {
				list.push({
					id: `__legacy__::${name}`,
					name,
					displayName: name,
					worldId: "__legacy__",
					preset: (preset && typeof preset === "object") ? preset : {},
					isCurrentWorld: true
				});
			}
		}

		if (!list.length) {
			ui.notifications.warn(LT.macro.settingsPresetNoneFound());
			return;
		}

		// Disambiguate duplicates by name across worlds
		const counts = {};
		for (const p of list) counts[p.name] = (counts[p.name] || 0) + 1;
		for (const p of list) {
			if (counts[p.name] > 1) p.displayName = `${p.name} (${p.worldId})`;
		}

		// Sort: current world first, then name, then worldId
		list.sort((a, b) => {
			if (a.isCurrentWorld !== b.isCurrentWorld) return a.isCurrentWorld ? -1 : 1;
			const an = a.name.toLowerCase();
			const bn = b.name.toLowerCase();
			if (an !== bn) return an.localeCompare(bn);
			return a.worldId.localeCompare(b.worldId);
		});

		// Build index for lookups on click
		const presetIndex = {};
		for (const p of list) presetIndex[p.id] = p;

		const options = list
			.map(p => `<option value="${hlp_esc(p.id)}">${hlp_esc(p.displayName)}</option>`)
			.join("");

		const content = `
			<div style="min-width:420px;display:flex;flex-direction:column;gap:.75rem;">
				<div style="display:flex;gap:.5rem;align-items:center;">
					<label style="min-width:9rem;">${LT.settingsPresetsBtn()}</label>
					<select name="presetName" style="flex:1;">${options}</select>
				</div>
			</div>
		`;

		const dlg = new foundry.applications.api.DialogV2({
			window: {
				title: LT.macro.titleInspectPreset(),
				icon: "fas fa-magnifying-glass"
			},
			content,
			buttons: [
				{ action: "inspect", label: LT.macro.btnInspect(), default: true },
				{ action: "cancel", label: LT.buttons.cancel() }
			],
			submit: (ctx) => ctx.action
		});

		const onRender = (app) => {
			if (app !== dlg) return;
			Hooks.off("renderDialogV2", onRender);

			try {
				const el = app.element;

				el.style.minWidth = "420px";
				el.style.maxWidth = "600px";
				el.style.maxHeight = "600px";
				el.style.overflow = "hidden";
				DL("settings-presets.js | BBMM Preset Picker: applied size clamps.");
			} catch (e) {
				DL(2, "settings-presets.js | BBMM Preset Picker: failed to apply size clamps", e);
			}

			try { dlg.setPosition({ height: "auto", left: null, top: null }); } catch {}

			const form = app.element?.querySelector("form");
			if (!form) return;
			form.querySelectorAll("button").forEach(b => b.setAttribute("type", "button"));

			form.addEventListener("click", (ev) => {
				const btn = ev.target.closest?.("button");
				if (!(btn instanceof HTMLButtonElement)) return;

				const action = btn.dataset.action || "";
				if (!["inspect", "cancel"].includes(action)) return;

				ev.preventDefault();

				if (action === "cancel") {
					app.close();
					return;
				}

				const sel = /** @type {HTMLSelectElement} */ (form.elements.namedItem("presetName"));
				const presetId = sel?.value;
				if (!presetId) {
					ui.notifications.warn(LT.macro.selectPreset());
					return;
				}

				const picked = presetIndex[presetId];
				const preset = picked?.preset ?? {};
				const items = toPresetItems(preset);

				if (!items.length) {
					ui.notifications.error(LT.macro.presetMalformed());
					return;
				}

				app.close();
				new BBMMPresetInspector({ name: picked.displayName, items }).render(true);
			});
		};

		Hooks.on("renderDialogV2", onRender);

		dlg.render(true);
	} catch (err) {
		DL(3, "settings-presets.js | openPresetInspector(): error", err);
		ui.notifications.error(LT.macro.failedOpenPresetInspector());
	}
}
