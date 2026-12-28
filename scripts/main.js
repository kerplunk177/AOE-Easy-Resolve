console.log("AoE Easy Resolve | Script loaded successfully.");
const MODULE_ID = "aoe-easy-resolve";

function getSystemFlags(doc) {
    return doc?.flags?.[game.system.id] || doc?.flags?.pf2e || doc?.flags?.sf2e || {};
}

window.aoeEasyResolvePresets = {};
window.aoeEasyResolveExternalModules = new Map();

async function loadExperimentalPresets() {
    let enabled = false;
    try { enabled = !!game.settings.get(MODULE_ID, "enableExperimentalPresets"); } catch (e) {}
    if (!enabled) {
        window.aoeEasyResolvePresets = {};
        return;
    }
    try {
        const resp = await fetch(`modules/${MODULE_ID}/data/aoe-presets-release.json`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        window.aoeEasyResolvePresets = data?.presets || {};
        console.log(`AoE Easy Resolve | Loaded ${Object.keys(window.aoeEasyResolvePresets).length} experimental presets.`);
    } catch (err) {
        console.error("AoE Easy Resolve | Failed to load experimental preset pack:", err);
        window.aoeEasyResolvePresets = {};
    }
}

function hasUserAoEConfig(doc) {
    const raw = doc?.flags?.[MODULE_ID];
    if (!raw || typeof raw !== "object") return false;
    return Object.keys(raw).some(k => k !== "wizardMode");
}

function getExternalModuleOverride(doc, slug) {
    if (!doc) return null;

    for (const [modId, handler] of window.aoeEasyResolveExternalModules.entries()) {
        if (!game.modules.get(modId)?.active) continue;
        try {
            const res = handler(doc, slug);
            if (res === true) return { claimed: true, flags: {}, sourceModule: modId };
            if (res && typeof res === "object") return { claimed: true, flags: res, sourceModule: modId };
        } catch (e) {
            console.error(`AoE Easy Resolve | External preset handler "${modId}" failed:`, e);
        }
    }

    if (isThrallHelperActive()) {
        const name = doc.name || "";
        const thrallSlugs = new Set(["harm", "necrotic-bomb", "necrotic-blast"]);
        const hasThrallFlags = !!(doc.flags?.["necromancer-thrall-helper"] && Object.keys(doc.flags["necromancer-thrall-helper"]).length > 0);
        if (thrallSlugs.has(slug) || name.includes("Necrotic Bomb") || name.includes("Necrotic Blast") || name === "Harm" || hasThrallFlags) {
            return { claimed: true, flags: {}, sourceModule: "necromancer-thrall-helper" };
        }
    }

    return null;
}

function getBaseAoEFlags(doc) {
    if (!doc) return {};

    // Tier 1: Explicit user configuration always takes highest precedence
    if (hasUserAoEConfig(doc)) {
        return doc.flags[MODULE_ID];
    }

    const slug = String(doc.slug || doc.system?.slug || "").trim().toLowerCase();

    // Tier 2: Active companion modules (e.g., Necromancer Thrall Helper) supersede presets
    const ext = getExternalModuleOverride(doc, slug);
    if (ext?.claimed) {
        return { ...ext.flags, _aerSource: "module", _aerSourceModule: ext.sourceModule };
    }

    // Tier 3: Experimental curated presets (opt-in fallback)
    let presetsEnabled = false;
    try { presetsEnabled = !!game.settings.get(MODULE_ID, "enableExperimentalPresets"); } catch (e) {}
    if (presetsEnabled && slug && window.aoeEasyResolvePresets?.[slug]) {
        return { ...window.aoeEasyResolvePresets[slug], _aerSource: "preset" };
    }

    return doc.flags?.[MODULE_ID] || {};
}

function getEffectiveAoEFlags(originItem, variantId = null) {
    const base = getBaseAoEFlags(originItem);
    if (!variantId) return base;

    const rawVariants = Array.isArray(base.variants) ? base.variants : Object.values(base.variants || {});
    const variant = rawVariants.find(v => v && (v.id === variantId || v.label === variantId));
    if (!variant) return base;

    const merged = foundry.utils.deepClone(base);
    const vClone = foundry.utils.deepClone(variant);

    const vDeclaresMode = ("provideTemplate" in vClone) || ("enableMultiTarget" in vClone) || ("tacticalDrawing" in vClone) || !!vClone.templateType;
    if (vDeclaresMode) {
        merged.provideTemplate = false;
        merged.enableMultiTarget = false;
        merged.tacticalDrawing = false;
    }

    const baseRules = Array.isArray(base.rules) ? foundry.utils.deepClone(base.rules) : Object.values(foundry.utils.deepClone(base.rules || {}));
    const varRules = Array.isArray(vClone.rules) ? vClone.rules : Object.values(vClone.rules || {});
    delete vClone.rules;

    for (const [k, val] of Object.entries(vClone)) {
        if (val === undefined || k === "id" || k === "label") continue;
        if ((k === "multipliers" || k === "persistentMultipliers") && val && typeof val === "object") {
            merged[k] = { ...(merged[k] || {}), ...val };
        } else {
            merged[k] = val;
        }
    }

    if (vClone.templateType && !("provideTemplate" in vClone) && !merged.enableMultiTarget && !merged.tacticalDrawing) {
        merged.provideTemplate = true;
    }
    if (vClone.baseDamage && !("useCustomDamage" in vClone)) {
        merged.useCustomDamage = true;
    }
    if ((vClone.saveType || vClone.dcType || vClone.saveDC) && !("useOverride" in vClone)) {
        merged.useOverride = true;
    }
    if (base.gmNote && variant.gmNote && base.gmNote !== variant.gmNote) {
        merged.gmNote = `${base.gmNote} | ${variant.gmNote}`;
    }

    merged.rules = [...baseRules, ...varRules];
    merged._variantId = variant.id;
    merged._variantLabel = variant.label || variant.id;
    return merged;
}
window.aoeEasyResolveCache = null;
window.aoeEasyResolveQueue = Promise.resolve();
window.aoeEasyResolveDebounce = {};

// --- NATIVE SOCKET ROUTER ---
async function handleSocketPayload(data) {
    window.aoeEasyResolveQueue = window.aoeEasyResolveQueue.then(async () => {
        try {
            const api = game.modules.get(MODULE_ID)?.api;
            if (!api) {
                console.error("AoE Easy Resolve | ROUTER DEAD: API not attached to module object!");
                return;
            }

            if (data.action === "updateSaveRoll") {
                await api.updateTargetState(data.messageId, data.tokenId, {
                    hasRolled: true,
                    rollTotal: data.rollTotal,
                    rollFormula: data.rollFormula,
                    rollTooltip: data.rollTooltip,
                    degreeOfSuccess: data.dos,
                    unadjustedDegreeOfSuccess: data.unadjustedDos,
                    hasUsedHeroPoint: data.hasUsedHeroPoint || false,
                    hasCover: data.hasCover || false
                });

            } else if (data.action === "updateDamageRoll") {
                await api.updateDamageState(data.messageId, data);

            } else if (data.action === "createPendingCard") {
                const gmIds = game.users.filter(u => u.isGM).map(u => u.id);
                await ChatMessage.create({
                    speaker: data.speaker || ChatMessage.getSpeaker(),
                    content: data.content,
                    whisper: gmIds,
                    flags: {
                        [MODULE_ID]: data.flags
                    }
                });

            } else if (data.action === "toggleMasteryType") {
                await api.updateTargetState(data.messageId, data.tokenId, {
                    dmgTypeOverride: data.dmgType
                });

            } else if (data.action === "sustainRegionAction") {
                const targetScene = game.scenes.get(data.sceneId) || canvas.scene;
                const targetRegion = targetScene?.regions.get(data.regionId);
                const promptMsg = data.messageId ? game.messages.get(data.messageId) : null;

                if (!targetRegion) {
                    if (promptMsg) {
                        await promptMsg.update({
                            [`flags.${MODULE_ID}.sustainStatus`]: "expired",
                            content: `<div class="aoe-easy-resolve-card"><div style="text-align:center;color:#888;font-style:italic;">Region is no longer on the canvas.</div></div>`
                        });
                    }
                    return;
                }

                const rName = targetRegion.getFlag(MODULE_ID, "itemName") || targetRegion.name;
                if (data.subAction === "dismiss") {
                    await targetRegion.delete();
                    if (promptMsg) {
                        await promptMsg.update({
                            [`flags.${MODULE_ID}.sustainStatus`]: "dismissed",
                            content: `<div class="aoe-easy-resolve-card"><div style="text-align:center;"><strong>${rName}</strong> - <span style="color:#ff8a8a;">Dismissed</span> (effects cleared).</div></div>`
                        });
                    }
                } else if (data.subAction === "sustain" || data.subAction === "rescan") {
                    const roundNum = game.combat?.round ?? "";
                    if (promptMsg) {
                        const label = data.subAction === "rescan" ? "Sustained & Re-Scanned" : "Sustained";
                        await promptMsg.update({
                            [`flags.${MODULE_ID}.sustainStatus`]: data.subAction,
                            content: `<div class="aoe-easy-resolve-card"><div style="text-align:center;"><strong>${rName}</strong> - <span style="color:#4ade80;">${label}${roundNum ? ` (Round ${roundNum})` : ""}</span></div></div>`
                        });
                    }
                    if (data.subAction === "rescan") {
                        const originItem = await resolveOriginUuid(targetRegion.getFlag(MODULE_ID, "originItemUuid"));
                        await generateTemplateCard(targetRegion, {
                            variantId: targetRegion.getFlag(MODULE_ID, "variantId") || null,
                            itemName: `${rName} (Sustained)`,
                            saveType: targetRegion.getFlag(MODULE_ID, "saveType") || "reflex",
                            saveDC: targetRegion.getFlag(MODULE_ID, "saveDC") || null,
                            isBasicSave: targetRegion.getFlag(MODULE_ID, "isBasicSave") ?? true,
                            originItem: originItem,
                            hazardDamage: targetRegion.getFlag(MODULE_ID, "hazardDamage") || null,
                            hazardDuration: targetRegion.getFlag(MODULE_ID, "duration") || null,
                            originMessageId: null,
                            castLevel: targetRegion.getFlag(MODULE_ID, "castLevel") || 1
                        });
                    }
                }

            } else if (data.action === "updateRegion") {
                const targetScene = game.scenes.get(data.sceneId);
                const targetRegion = targetScene?.regions.get(data.regionId);

                if (targetRegion) {
                    const regionUpdates = {
                        
                        visibility: CONST.REGION_VISIBILITY?.ALWAYS ?? 2,
                        [`flags.${MODULE_ID}.variantId`]: data.variantId || null,
                        [`flags.${MODULE_ID}.isAoERegion`]: true,
                        [`flags.${MODULE_ID}.originItemUuid`]: data.originItemUuid,
                        [`flags.${MODULE_ID}.persistentRules`]: data.persistentRules,
                        [`flags.${MODULE_ID}.saveDC`]: data.saveDC,
                        [`flags.${MODULE_ID}.saveType`]: data.saveType || "reflex",
                        [`flags.${MODULE_ID}.isBasicSave`]: data.isBasicSave ?? true,
                        [`flags.${MODULE_ID}.itemName`]: data.itemName || targetRegion.name,
                        [`flags.${MODULE_ID}.hazardDamage`]: data.hazardDamage || null,
                        [`flags.${MODULE_ID}.castLevel`]: data.castLevel || 1,
                        [`flags.${MODULE_ID}.duration`]: data.hazardDuration,
                        [`flags.${MODULE_ID}.isSustained`]: !!data.isSustained,
                        [`flags.${MODULE_ID}.sustainRetrigger`]: !!data.sustainRetrigger,
                        [`flags.${MODULE_ID}.casterActorId`]: data.casterActorId || null,
                        [`flags.${MODULE_ID}.casterUserId`]: data.casterUserId || null,
                        [`flags.${MODULE_ID}.spawnRound`]: targetRegion.getFlag(MODULE_ID, "spawnRound") ?? game.combat?.round,
                        [`flags.${MODULE_ID}.spawnTurn`]: targetRegion.getFlag(MODULE_ID, "spawnTurn") ?? game.combat?.turn
                    };
                    if (data.userColor) regionUpdates.color = data.userColor;
                    if (data.elevation) regionUpdates.elevation = data.elevation;
                    await targetRegion.update(regionUpdates);

                    const hasBehavior = targetRegion.behaviors?.some(b => b.name === `AoE Easy Resolve Controller`);
                    if (!hasBehavior && data.subscribedEvents?.length > 0) {
                        await targetRegion.createEmbeddedDocuments("RegionBehavior", [{
                            name: `AoE Easy Resolve Controller`,
                            type: `executeScript`,
                            system: {
                                events: data.subscribedEvents,
                                source: `console.log('AoE Easy Resolve | Region Behavior Script Firing!', event);\nif (game.modules.get('${MODULE_ID}')?.api?.handleRegionEvent) {\n  game.modules.get('${MODULE_ID}').api.handleRegionEvent(event, '${data.originItemUuid}');\n}`
                            }
                        }]);
                    }

                    const hasTerrainBehavior = targetRegion.behaviors?.some(b => b.name === `AoE Difficult Terrain`);
                    if (!hasTerrainBehavior && (data.terrainEffect === "difficult" || data.terrainEffect === "greater")) {
                        const cost = data.terrainEffect === "greater" ? 3 : 2;
                        await targetRegion.createEmbeddedDocuments("RegionBehavior", [{
                            name: "AoE Difficult Terrain",
                            type: "modifyMovementCost",
                            system: { difficulties: { walk: cost, crawl: cost, climb: cost, swim: cost, fly: cost, burrow: cost } }
                        }]);
                    }
                }
            }
        } catch (error) { 
            console.error(`${MODULE_ID} | SOCKET ROUTER CRASHED:`, error); 
        }
    }).catch(err => { 
        console.error(`${MODULE_ID} | Queue encountered an error:`, err); 
    });
}

// --- HEAVY DIAGNOSTIC MASTER ROUTER ---
window.aoeEasyResolveRoute = function(action, payload) {
    payload.action = action;

    let cleanPayload;
    try {
        cleanPayload = JSON.parse(JSON.stringify(payload));
    } catch (err) {
        console.error("AoE Easy Resolve | Failed to sanitize payload! Hidden circular reference detected:", err);
        return;
    }

    if (game.user.isGM) {
        console.log(`AoE Easy Resolve | GM Local Route Triggered: ${action}`);
        handleSocketPayload(cleanPayload);
    } else {
        console.log(`AoE Easy Resolve | Player Emitting Clean Socket: ${action}`, cleanPayload);
        game.socket.emit(`module.${MODULE_ID}`, cleanPayload);
    }
};

// --- FOUNDRY V14 COMPATIBILITY WRAPPERS ---
const renderHBS = async (templatePath, data) => {
    if (foundry.applications?.handlebars?.renderTemplate) {
        return await foundry.applications.handlebars.renderTemplate(templatePath, data);
    }
    return await renderTemplate(templatePath, data);
};

// Wraps a Macro document so downstream DC, scaling, and rule helpers can treat it like an Item
function wrapOriginDoc(doc, explicitActor = null) {
    if (!doc || doc.documentName !== "Macro") return doc;
    const resolvedActor = explicitActor || canvas.tokens?.controlled?.[0]?.actor || game.user.character || null;
    return new Proxy(doc, {
        get(target, prop) {
            if (prop === "actor") return resolvedActor;
            if (prop === "getRollData") return () => resolvedActor?.getRollData?.() || {};
            if (prop === "system") return { level: { value: resolvedActor?.level || 1 }, traits: { value: [] } };
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
        }
    });
}

async function resolveOriginUuid(uuid) {
    if (!uuid) return null;
    try {
        const doc = await fromUuid(uuid);
        return wrapOriginDoc(doc);
    } catch (e) {
        return null;
    }
}

function startTacticalStampMode(originDoc, flags, castLevel = 1) {
    const limit = parseInt(flags.tacticalBlocks) || 4;
    let shapes = [];

    ui.notifications.info(`AoE Easy Resolve | STAMP MODE: Click grid squares to stamp up to ${limit} squares. Right-click to finish early.`);
    canvas.regions.activate();

    const ghostContainer = new PIXI.Container();
    canvas.interface.addChild(ghostContainer);

    const size = canvas.dimensions.size;
    const activeColor = (flags.useCustomColor && flags.customColor) ? flags.customColor : (game.user.color?.css || game.user.color || "#ff0000");
    const numColor = Color.from(activeColor).valueOf();

    const hoverCursor = new PIXI.Graphics();
    hoverCursor.beginFill(numColor, 0.15);
    hoverCursor.lineStyle(2, numColor, 0.4);
    hoverCursor.drawRect(0, 0, size, size);
    hoverCursor.endFill();
    ghostContainer.addChild(hoverCursor);

    const finishStamping = async () => {
        canvas.app.stage.off('pointerdown', onStampClick);
        canvas.app.stage.off('pointermove', onStampMove);
        if (!ghostContainer.destroyed) ghostContainer.destroy({ children: true });

        if (shapes.length > 0) {
            await canvas.scene.createEmbeddedDocuments("Region", [{
                name: `${originDoc?.name || "Hazard"} Zone`,
                color: activeColor,
                levels: canvas.level?.id ? [canvas.level.id] : [],
                highlightMode: "coverage",
                shapes: shapes,
                elevation: { bottom: -1000, top: 1000 },
                flags: {
                    [game.system.id]: { origin: { uuid: originDoc?.uuid, castLevel: castLevel } },
                    ...(flags._variantId ? { [MODULE_ID]: { variantId: flags._variantId } } : {})
                }
            }]);
        } else {
            ui.notifications.warn("AoE Easy Resolve | Stamping cancelled (no squares placed).");
        }
    };

    const getSnappedPosition = (pos) => {
        try {
            if (canvas.grid.getTopLeftPoint) {
                const pt = canvas.grid.getTopLeftPoint(pos);
                return { sx: pt.x, sy: pt.y };
            } else {
                const rc = canvas.grid.grid.getGridPositionFromPixels(pos.x, pos.y);
                const pt = canvas.grid.grid.getPixelsFromGridPosition(rc[0], rc[1]);
                return { sx: pt[0], sy: pt[1] };
            }
        } catch (e) {
            return { sx: Math.floor(pos.x / size) * size, sy: Math.floor(pos.y / size) * size };
        }
    };

    const onStampMove = (event) => {
        if (!canvas.ready || ghostContainer.destroyed) {
            canvas.app.stage.off('pointerdown', onStampClick);
            canvas.app.stage.off('pointermove', onStampMove);
            return;
        }
        const pos = event.data.getLocalPosition(canvas.interface);
        const { sx, sy } = getSnappedPosition(pos);

        hoverCursor.x = sx;
        hoverCursor.y = sy;
        hoverCursor.alpha = shapes.some(s => s.x === sx && s.y === sy) ? 0 : 1;
    };

    const onStampClick = async (event) => {
        if (!canvas.ready || ghostContainer.destroyed) {
            canvas.app.stage.off('pointerdown', onStampClick);
            canvas.app.stage.off('pointermove', onStampMove);
            return;
        }
        if (event.data.button === 2) return finishStamping();
        if (event.data.button !== 0) return;

        const pos = event.data.getLocalPosition(canvas.interface);
        const { sx, sy } = getSnappedPosition(pos);

        if (shapes.some(s => s.x === sx && s.y === sy)) return;

        shapes.push({ type: "rectangle", x: sx, y: sy, width: size, height: size });

        const g = new PIXI.Graphics();
        g.beginFill(numColor, 0.4);
        g.lineStyle(2, numColor, 0.8);
        g.drawRect(sx, sy, size, size);
        g.endFill();
        ghostContainer.addChild(g);
        ghostContainer.addChild(hoverCursor);

        if (shapes.length >= limit) finishStamping();
    };

    setTimeout(() => {
        canvas.app.stage.on('pointerdown', onStampClick);
        canvas.app.stage.on('pointermove', onStampMove);
    }, 100);
}
// --- AGENT / JEEVES CONFIGURATION BRIDGE ---
const AER_AGENT_ALIASES = {
    templateType: {
        burst: "circle", circle: "circle", sphere: "circle", radius: "circle",
        cone: "cone",
        line: "ray", ray: "ray",
        emanation: "emanation", aura: "emanation"
    },
    saveType: {
        fort: "fortitude", fortitude: "fortitude",
        ref: "reflex", reflex: "reflex",
        will: "will"
    },
    dcType: {
        custom: "custom", static: "custom", fixed: "custom",
        highest: "highest", best: "highest",
        class: "class", classdc: "class", "class-dc": "class",
        spell: "spell", spelldc: "spell", "spell-dc": "spell"
    },
    scaleMode: {
        none: "none",
        spellrank: "spellRank", "spell-rank": "spellRank", rank: "spellRank",
        cantrip: "cantrip",
        actorlevel: "actorLevel", "actor-level": "actorLevel", level: "actorLevel"
    },
    terrainEffect: {
        none: "none", normal: "none",
        difficult: "difficult", "difficult-terrain": "difficult",
        greater: "greater", "greater-difficult": "greater", "greater-difficult-terrain": "greater"
    },
    baseEffect: {
        standard: "standard", damage: "standard", normal: "standard",
        heal: "heal", healing: "heal",
        immune: "immune", none: "immune", ignore: "immune"
    },
    ruleContext: {
        attack: "attack", strike: "attack",
        save: "save", savingthrow: "save", "saving-throw": "save",
        reactivesave: "reactiveSave", "reactive-save": "reactiveSave",
        tokenenter: "tokenEnter", enter: "tokenEnter",
        tokenexit: "tokenExit", exit: "tokenExit",
        tokenmove: "tokenMove", move: "tokenMove",
        turnstart: "turnStart", startofturn: "turnStart", "turn-start": "turnStart",
        turnend: "turnEnd", endofturn: "turnEnd", "turn-end": "turnEnd"
    },
    ruleOutcome: {
        always: "always", any: "always",
        criticalsuccess: "criticalSuccess", critsuccess: "criticalSuccess", cs: "criticalSuccess", "critical-success": "criticalSuccess",
        success: "success", pass: "success", hit: "success", s: "success",
        successorbetter: "successOrBetter", "success-or-better": "successOrBetter",
        successorworse: "successOrWorse", "success-or-worse": "successOrWorse", "not-critical-success": "successOrWorse",
        failure: "failure", fail: "failure", miss: "failure", f: "failure",
        failorworse: "failOrWorse", failureorworse: "failOrWorse", "fail-or-worse": "failOrWorse", "failure-or-worse": "failOrWorse",
        criticalfailure: "criticalFailure", critfail: "criticalFailure", cf: "criticalFailure", "critical-failure": "criticalFailure"
    },
    alliance: {
        all: "all", everyone: "all", any: "all",
        enemy: "enemy", enemies: "enemy", foe: "enemy", foes: "enemy",
        ally: "ally", allies: "ally", friendly: "ally"
    },
    condition: {
        suppressing: "suppressed", suppress: "suppressed",
        "flat-footed": "off-guard", flatfooted: "off-guard", offguard: "off-guard",
        blind: "blinded", deaf: "deafened", dazzle: "dazzled",
        frighten: "frightened", shaken: "frightened",
        sicken: "sickened", slow: "slowed", stun: "stunned",
        grab: "grabbed", restrain: "restrained", immobilize: "immobilized",
        enfeeble: "enfeebled", paralyze: "paralyzed", flee: "fleeing",
        fascinate: "fascinated", clumsy: "clumsy", prone: "prone"
    },
    moveDirection: {
        push: "push", away: "push", knockback: "push", shove: "push",
        pull: "pull", toward: "pull", towards: "pull", drag: "pull"
    },
    durationUnit: {
        round: "rounds", rounds: "rounds",
        minute: "minutes", minutes: "minutes",
        hour: "hours", hours: "hours",
        day: "days", days: "days",
        unlimited: "unlimited", permanent: "unlimited"
    },
    durationExpiry: {
        "turn-start": "turn-start", start: "turn-start", turnstart: "turn-start",
        "turn-end": "turn-end", end: "turn-end", turnend: "turn-end"
    }
};

function getSystemConditionManager() {
    return game[game.system.id]?.ConditionManager || game.pf2e?.ConditionManager || null;
}

function getSystemDamageTypeKeys() {
    const sysCfg = CONFIG[game.system.id.toUpperCase()] || CONFIG.PF2E || {};
    return Object.keys(sysCfg.damageTypes || {});
}

function normalizeEnum(map, val, fallback = null) {
    if (val === undefined || val === null || val === "") return fallback;
    const key = String(val).trim().toLowerCase().replace(/\s+/g, "");
    return map[key] || map[String(val).trim().toLowerCase()] || fallback;
}

async function resolveAgentDocument(docOrUuid) {
    if (!docOrUuid) return null;
    if (typeof docOrUuid === "string") {
        try { return await fromUuid(docOrUuid); } catch (e) { return null; }
    }
    return docOrUuid;
}

function canAgentConfigure(doc) {
    if (!doc) return { allowed: false, reason: "Document not found." };
    const allowedDocTypes = ["Item", "Macro"];
    if (!allowedDocTypes.includes(doc.documentName)) {
        return { allowed: false, reason: `Unsupported document type "${doc.documentName}". Expected Item or Macro.` };
    }
    if (doc.documentName === "Item" && !["spell", "feat", "action", "consumable", "weapon", "equipment", "melee"].includes(doc.type)) {
        return { allowed: false, reason: `Item type "${doc.type}" is not supported by AoE Easy Resolve.` };
    }
    if (game.user.isGM) return { allowed: true };

    const allowPlayers = game.settings.get(MODULE_ID, "allowPlayerAgentConfig");
    if (!allowPlayers) {
        return { allowed: false, reason: "AI AoE configuration is currently restricted to the GM." };
    }
    if (doc.documentName !== "Item" || !doc.actor || !doc.isOwner) {
        return { allowed: false, reason: "Players may only configure owned items on their own actors." };
    }
    return { allowed: true };
}

async function resolveConditionReference(rawInput) {
    if (!rawInput || !String(rawInput).trim()) return { value: "", valid: true, warning: null };
    let clean = String(rawInput).trim();
    const uuidMatch = clean.match(/@UUID\[(.*?)\]/);
    if (uuidMatch) clean = uuidMatch[1];
    if (clean.includes("{")) clean = clean.split("{")[0];

    if (clean.includes(".")) {
        try {
            const doc = await fromUuid(clean);
            if (doc) return { value: clean, valid: true, name: doc.name, warning: null };
        } catch (e) {}
        return { value: clean, valid: false, warning: `Compendium/World UUID "${clean}" could not be resolved.` };
    }

    const lowered = clean.toLowerCase().replace(/\s+/g, "-");
    const mapped = AER_AGENT_ALIASES.condition[lowered] || lowered;
    const cm = getSystemConditionManager();
    if (cm?.getCondition) {
        const cond = cm.getCondition(mapped);
        if (cond) return { value: mapped, valid: true, name: cond.name, warning: mapped !== lowered ? `Normalized condition "${rawInput}" to "${mapped}".` : null };
    }
    return { value: mapped, valid: false, warning: `Condition slug "${mapped}" was not found in ConditionManager. Verify spelling or pass a full Compendium UUID.` };
}

function getAgentSchema() {
    const cm = getSystemConditionManager();
    
    const conditionSlugs = cm?.conditionsSlugs
        ? Array.from(cm.conditionsSlugs).sort()
        : ["blinded", "clumsy", "dazzled", "deafened", "enfeebled", "fascinated", "fleeing", "frightened", "grabbed", "immobilized", "off-guard", "paralyzed", "prone", "restrained", "sickened", "slowed", "stunned", "suppressed"];

    return {
        supportedEngineFeatures: [
            "custom_effect_item",
            "sustain_move_zone",
            "forced_movement",
            "outcome_gated_persistent_damage",
            "gm_note",
            "outcome_note",
            "multi_variant_ability"
        ],
        module: MODULE_ID,
        system: game.system.id,
        notes: [
            "Call inspectItem(itemUuid) first to see native stats, current flags, and diagnostics.",
            "Call configureItem(itemUuid, patch, { dryRun: true }) to validate and generate a diff preview before applying.",
            "Prefer addRules / removeRules over replaceRules so existing user rules are preserved.",
            "AI-authored rules are stored with isWizardRule: false so saving the Wizard UI never overwrites them."
        ],
        fields: {
            persistentMultipliers: "{ criticalSuccess, success, failure, criticalFailure } - Multipliers for native persistent damage instances (default for basic saves: '0' / '0' / '1' / '2').",
            isSustained: "boolean - Prompts the caster on their turn to Sustain or Dismiss the Region; dismissing strips linked effects.",
            sustainRetrigger: "boolean - Adds a 'Sustain & Re-Scan' button to re-trigger saves after moving a sustained zone.",
            provideTemplate: "boolean - Show a template placement button on chat cards (mutually exclusive with enableMultiTarget / tacticalDrawing).",
            templateType: { type: "enum", values: ["circle", "cone", "ray", "emanation"], aliases: { burst: "circle", line: "ray" } },
            templateDistance: "number (feet, e.g. 15, 20, 30).",
            enableMultiTarget: "boolean - Resolve directly against manually targeted tokens instead of a template.",
            tacticalDrawing: "boolean - Use grid-square stamping / freehand polygon regions.",
            tacticalBlocks: "number | '' - Max grid squares for tactical stamping (blank = unlimited).",
            excludeCaster: "boolean - Exclude the caster token from emanations/auras.",
            zoneHeight: "number | '' - Vertical height ceiling in feet (blank = infinite).",
            useCustomColor: "boolean",
            customColor: "string - Hex color like '#ff5500'.",
            useOverride: "boolean - Override system saving throw (required for weapons/actions with no native save statistic).",
            isBasicSave: "boolean - True for standard basic save multipliers (0 / 0.5 / 1 / 2).",
            saveType: { type: "enum", values: ["fortitude", "reflex", "will"] },
            dcType: { type: "enum", values: ["custom", "highest", "class", "spell"] },
            saveDC: "number | '' - Used when dcType is 'custom'.",
            multipliers: "{ criticalSuccess, success, failure, criticalFailure } - Numeric strings like '0', '0.5', '1', '2'.",
            useCustomDamage: "boolean - Override native item damage with baseDamage / damageParts.",
            baseDamage: "string - PF2e/SF2e damage formula, e.g. '2d6[fire] + 1d6[piercing]'.",
            damageParts: "Array<{ dice: number|string, die: 'd4'|'d6'|'d8'|'d10'|'d12', type: string }> - Optional structured dice list; syncs baseDamage.",
            scaleDamage: "string - Bonus dice per scaling step, e.g. '1d6'.",
            scaleMode: { type: "enum", values: ["none", "spellRank", "cantrip", "actorLevel"] },
            isAreaDamage: "boolean - Force area-damage/area-effect roll options (triggers swarm weaknesses).",
            hazardDuration: "number | '' - Auto-delete region after N combat rounds (blank = instant/infinite).",
            terrainEffect: { type: "enum", values: ["none", "difficult", "greater"] },
            enemyBaseEffect: { type: "enum", values: ["standard", "heal", "immune"] },
            allyBaseEffect: { type: "enum", values: ["standard", "heal", "immune"] },
            ignoreAoE: "boolean - Completely disable AoE Easy Resolve on this item.",
            gmNote: "string - Card-level GM/caster reminder banner shown on the save card and Resolution Summary for secondary narrative mechanics, manual triggers, or multi-stage tracking.",
            variants: "Array<Variant> - Distinct selectable modes for multi-option spells/weapons (e.g., Draconic Fury, Chromatic Wall). 1-3 variants paint as buttons on the cast card; 4+ paint as a dropdown + Use button."
        },
        ruleOperations: {
            addRules: "Array<Rule> - Appends rules (deduplicates/updates matching context+outcome+conditionUuid+alliance+trait).",
            removeRules: "Array<{ index?: number, context?: string, outcome?: string, conditionUuid?: string }>",
            replaceRules: "Array<Rule> - Replaces all manual rules (use only when explicitly resetting rules)."
        },
        variantOperations: {
            addVariants: "Array<Variant> - Adds or updates variants matched by id/label without wiping other variants.",
            removeVariants: "Array<string> - Removes variants by id or label.",
            replaceVariants: "Array<Variant> - Replaces the entire variants array."
        },
        variantSchema: {
            id: "string - Stable slug (auto-generated from label if omitted).",
            label: "string (required) - Button / dropdown display name (e.g. 'Fire Cone', 'Red Wall').",
            provideTemplate: "boolean",
            templateType: ["circle", "cone", "ray", "emanation"],
            templateDistance: "number (feet)",
            enableMultiTarget: "boolean",
            tacticalDrawing: "boolean",
            tacticalBlocks: "number | ''",
            excludeCaster: "boolean",
            zoneHeight: "number | ''",
            useCustomColor: "boolean",
            customColor: "string (hex)",
            noSave: "boolean - True if this variant applies automatically with no save.",
            useOverride: "boolean",
            isBasicSave: "boolean",
            saveType: ["fortitude", "reflex", "will"],
            dcType: ["custom", "highest", "class", "spell"],
            saveDC: "number | ''",
            multipliers: "{ criticalSuccess, success, failure, criticalFailure }",
            persistentMultipliers: "{ criticalSuccess, success, failure, criticalFailure }",
            useCustomDamage: "boolean",
            baseDamage: "string",
            scaleDamage: "string",
            scaleMode: ["none", "spellRank", "cantrip", "actorLevel"],
            isAreaDamage: "boolean",
            hazardDuration: "number | ''",
            isSustained: "boolean",
            sustainRetrigger: "boolean",
            terrainEffect: ["none", "difficult", "greater"],
            enemyBaseEffect: ["standard", "heal", "immune"],
            allyBaseEffect: ["standard", "heal", "immune"],
            gmNote: "string",
            rules: "Array<Rule> - Variant-specific rules (merged with base item rules when this variant is cast)."
        },
        ruleSchema: {
            
            context: ["save", "reactiveSave", "attack", "tokenEnter", "tokenExit", "tokenMove", "turnStart", "turnEnd"],
            outcome: ["always", "criticalSuccess", "success", "successOrBetter", "successOrWorse", "failure", "failOrWorse", "criticalFailure"],
            alliance: ["all", "enemy", "ally"],
            trait: "string - Optional comma-separated target traits (e.g. 'undead, plant').",
            conditionUuid: "string - Condition slug (e.g. 'suppressed', 'off-guard', 'frightened') or Compendium UUID.",
            conditionValue: "number | '' - Badge value for valued conditions (e.g. Frightened 2).",
            conditionDuration: "number | '' - Duration in rounds (wraps condition in a timed Effect item).",
            damageFormula: "string - Optional bonus damage formula.",
            damageType: "string - Optional damage type for bonus damage.",
            removeOnExit: "boolean - Remove condition when token leaves Region.",
            promptSave: "boolean - Trigger a reactive save card on Region event.",
            isPersistent: "boolean - When true, damageFormula applies a native persistent-damage condition to each matching target instead of rolling instant chat damage.",
            persistentDC: "number - Flat check DC for persistent damage (default 15).",
            customEffect: {
                description: "Synthesize a native PF2e/SF2e Effect item with Rule Elements when no standard condition slug exists.",
                name: "string (required)",
                descriptionText: "string (field key: 'description')",
                img: "string (optional icon path)",
                duration: "{ value: number, unit: 'rounds'|'minutes'|'hours'|'days'|'unlimited', expiry: 'turn-start'|'turn-end' }",
                rules: `Array<RuleElement> - Allowed keys: ${Array.from(AER_ALLOWED_RULE_KEYS).join(", ")}`
            },
            forcedMovement: "{ direction: 'push' | 'pull', distance: number (feet, e.g. 5, 10, 15) } - Respects the world allowTokenMovement setting; shows a manual chip if disabled.",
            note: "string - Outcome-gated reminder chip shown on matching targets' Resolution Summary rows and audit sheets (use for multi-day diseases, narrative riders, or manual conditions)."
        },
        damageTypes: getSystemDamageTypeKeys(),
        conditionSlugs
    };
}

async function inspectItemForAgent(docOrUuid) {
    const doc = await resolveAgentDocument(docOrUuid);
    if (!doc) return { ok: false, error: `Could not resolve document "${docOrUuid}".` };

    const perm = canAgentConfigure(doc);
    const flags = foundry.utils.deepClone(doc.flags?.[MODULE_ID] || {});
    const rawRules = Array.isArray(flags.rules) ? flags.rules : Object.values(flags.rules || {});
    const traits = doc.system?.traits?.value || [];
    const nativeSave = doc.system?.defense?.save || null;
    const nativeDamage = doc.system?.damage || null;

    const actions = doc.actor?.system?.actions || [];
    const matchingActions = actions.filter(a => a.item?.id === doc.id);
    const areaActions = [];
    for (const a of matchingActions) {
        if (["area-fire", "auto-fire"].includes(a.type)) areaActions.push(a.type);
        for (const alt of (a.altUsages || [])) {
            if (["area-fire", "auto-fire"].includes(alt.type)) areaActions.push(alt.type);
        }
    }

    const hasAreaTrait = traits.some(t => /^(area|automatic|burst|cone|line|splash)/i.test(t)) || areaActions.length > 0;
    const diagnostics = [];

    if (flags.ignoreAoE) {
        diagnostics.push("AoE Easy Resolve is explicitly disabled on this item (ignoreAoE: true).");
    }
    if (hasAreaTrait && !nativeSave?.statistic && !flags.useOverride) {
        diagnostics.push("Item has Area/Auto-Fire traits or actions but no native save statistic; without useOverride: true (e.g. Reflex vs Class DC), the card will render as 'No Saving Throw'.");
    }
    if (hasAreaTrait && !flags.isAreaDamage && flags.enableMultiTarget) {
        diagnostics.push("Multi-Target mode is enabled on an Area weapon without isAreaDamage: true; swarms may not trigger area weakness.");
    }
    if (flags.useOverride && flags.dcType === "custom" && !flags.saveDC) {
        diagnostics.push("useOverride is true with dcType 'custom', but saveDC is blank.");
    }
    if (flags.useCustomDamage && !flags.baseDamage && !(flags.damageParts?.length > 0)) {
        diagnostics.push("useCustomDamage is true, but no baseDamage or damageParts are defined.");
    }
    for (let i = 0; i < rawRules.length; i++) {
        const r = rawRules[i];
        if (r.conditionUuid) {
            const check = await resolveConditionReference(r.conditionUuid);
            if (!check.valid) diagnostics.push(`Rule #${i}: ${check.warning}`);
        }
    }

    return {
        ok: true,
        canModify: perm.allowed,
        permissionReason: perm.reason || null,
        document: {
            uuid: doc.uuid,
            id: doc.id,
            documentName: doc.documentName,
            type: doc.type,
            name: doc.name,
            actorUuid: doc.actor?.uuid || null,
            actorName: doc.actor?.name || null,
            traits,
            areaActions: [...new Set(areaActions)],
            hasNativeSave: !!nativeSave?.statistic,
            nativeSave: nativeSave ? {
                statistic: nativeSave.statistic || null,
                basic: !!nativeSave.basic,
                dc: nativeSave.dc?.value ?? null
            } : null,
            hasNativeDamage: !!(nativeDamage && Object.keys(nativeDamage).length > 0)
        },
        currentConfig: {
            ...flags,
            rules: rawRules
        },
        diagnostics
    };
}

async function normalizeAgentRule(rawRule, warnings) {
    const context = normalizeEnum(AER_AGENT_ALIASES.ruleContext, rawRule.context, "save");
    const outcome = normalizeEnum(AER_AGENT_ALIASES.ruleOutcome, rawRule.outcome, "failure");
    const alliance = normalizeEnum(AER_AGENT_ALIASES.alliance, rawRule.alliance, "all");

    const condCheck = await resolveConditionReference(rawRule.conditionUuid ?? rawRule.condition ?? rawRule.slug ?? "");
    if (condCheck.warning) warnings.push(condCheck.warning);

    const dmgTypeRaw = rawRule.damageType ? String(rawRule.damageType).trim().toLowerCase() : "";
    const validDmgTypes = getSystemDamageTypeKeys();
    if (dmgTypeRaw && validDmgTypes.length > 0 && !validDmgTypes.includes(dmgTypeRaw)) {
        warnings.push(`Damage type "${dmgTypeRaw}" is not in system damageTypes.`);
    }

    let customEffect = null;
    if (rawRule.customEffect && typeof rawRule.customEffect === "object" && rawRule.customEffect.name) {
        const ce = rawRule.customEffect;
        const dur = ce.duration || {};
        const unit = normalizeEnum(AER_AGENT_ALIASES.durationUnit, dur.unit, "rounds");
        const expiry = normalizeEnum(AER_AGENT_ALIASES.durationExpiry, dur.expiry, "turn-end");
        const val = unit === "unlimited" ? -1 : (dur.value !== undefined && dur.value !== "" ? Number(dur.value) : 1);

        const cleanRe = [];
        if (Array.isArray(ce.rules)) {
            for (const re of ce.rules) {
                if (re && typeof re === "object" && AER_ALLOWED_RULE_KEYS.has(re.key)) {
                    cleanRe.push(re);
                } else if (re?.key) {
                    warnings.push(`Rejected unsupported customEffect Rule Element key "${re.key}".`);
                }
            }
        }
        customEffect = {
            name: String(ce.name).trim(),
            description: ce.description ? String(ce.description).trim() : "",
            ...(ce.img ? { img: String(ce.img).trim() } : {}),
            duration: { value: isNaN(val) ? 1 : val, unit, expiry },
            rules: cleanRe
        };
    }

    let forcedMovement = null;
    if (rawRule.forcedMovement && typeof rawRule.forcedMovement === "object") {
        const dir = normalizeEnum(AER_AGENT_ALIASES.moveDirection, rawRule.forcedMovement.direction);
        const dist = Number(rawRule.forcedMovement.distance);
        if (dir && !isNaN(dist) && dist > 0) {
            forcedMovement = { direction: dir, distance: dist };
        } else {
            warnings.push(`Ignored invalid forcedMovement payload: ${JSON.stringify(rawRule.forcedMovement)}.`);
        }
    }

    return {
        context,
        outcome,
        alliance,
        trait: rawRule.trait ? String(rawRule.trait).trim() : "",
        conditionUuid: condCheck.value,
        conditionValue: rawRule.conditionValue !== undefined && rawRule.conditionValue !== null && rawRule.conditionValue !== "" ? Number(rawRule.conditionValue) : "",
        conditionDuration: rawRule.conditionDuration !== undefined && rawRule.conditionDuration !== null && rawRule.conditionDuration !== "" ? Number(rawRule.conditionDuration) : "",
        damageFormula: rawRule.damageFormula ? String(rawRule.damageFormula).trim() : "",
        damageType: dmgTypeRaw,
        isPersistent: !!rawRule.isPersistent,
        persistentDC: rawRule.persistentDC !== undefined && rawRule.persistentDC !== null && rawRule.persistentDC !== "" ? Number(rawRule.persistentDC) : "",
        ...(customEffect ? { customEffect } : {}),
        ...(forcedMovement ? { forcedMovement } : {}),
        note: rawRule.note ? String(rawRule.note).trim() : "",
        removeOnExit: !!rawRule.removeOnExit,
        promptSave: !!rawRule.promptSave,
        isWizardRule: false
    };
}

async function normalizeAgentVariant(rawVar, warnings, errors) {
    if (!rawVar || typeof rawVar !== "object") {
        errors.push("Each variant must be an object.");
        return null;
    }
    const label = String(rawVar.label || rawVar.name || rawVar.id || "").trim();
    if (!label) {
        errors.push("Variant is missing required 'label'.");
        return null;
    }
    const rawId = String(rawVar.id || label).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const out = { id: rawId || "variant", label };

    if ("provideTemplate" in rawVar) out.provideTemplate = !!rawVar.provideTemplate;
    if ("enableMultiTarget" in rawVar) out.enableMultiTarget = !!rawVar.enableMultiTarget;
    if ("tacticalDrawing" in rawVar) out.tacticalDrawing = !!rawVar.tacticalDrawing;
    if ("templateType" in rawVar) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.templateType, rawVar.templateType);
        if (!mapped) errors.push(`Variant "${label}": invalid templateType "${rawVar.templateType}".`);
        else {
            out.templateType = mapped;
            if (!("provideTemplate" in rawVar) && !out.enableMultiTarget && !out.tacticalDrawing) out.provideTemplate = true;
        }
    }
    if ("templateDistance" in rawVar) {
        const dist = Number(rawVar.templateDistance);
        if (isNaN(dist) || dist <= 0) errors.push(`Variant "${label}": invalid templateDistance "${rawVar.templateDistance}".`);
        else out.templateDistance = dist;
    }
    if ("tacticalBlocks" in rawVar) out.tacticalBlocks = rawVar.tacticalBlocks === "" || rawVar.tacticalBlocks === null ? "" : Number(rawVar.tacticalBlocks);
    if ("excludeCaster" in rawVar) out.excludeCaster = !!rawVar.excludeCaster;
    if ("zoneHeight" in rawVar) out.zoneHeight = rawVar.zoneHeight === "" || rawVar.zoneHeight === null ? "" : Number(rawVar.zoneHeight);
    if ("useCustomColor" in rawVar) out.useCustomColor = !!rawVar.useCustomColor;
    if ("customColor" in rawVar) {
        out.customColor = String(rawVar.customColor);
        if (!("useCustomColor" in rawVar)) out.useCustomColor = true;
    }

    if ("noSave" in rawVar) out.noSave = !!rawVar.noSave;
    if ("useOverride" in rawVar) out.useOverride = !!rawVar.useOverride;
    if ("isBasicSave" in rawVar) out.isBasicSave = !!rawVar.isBasicSave;
    if ("saveType" in rawVar) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.saveType, rawVar.saveType);
        if (!mapped) errors.push(`Variant "${label}": invalid saveType "${rawVar.saveType}".`);
        else {
            out.saveType = mapped;
            if (!("useOverride" in rawVar)) out.useOverride = true;
        }
    }
    if ("dcType" in rawVar) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.dcType, rawVar.dcType);
        if (!mapped) errors.push(`Variant "${label}": invalid dcType "${rawVar.dcType}".`);
        else {
            out.dcType = mapped;
            if (!("useOverride" in rawVar)) out.useOverride = true;
        }
    }
    if ("saveDC" in rawVar) {
        out.saveDC = rawVar.saveDC === "" || rawVar.saveDC === null ? "" : Number(rawVar.saveDC);
        if (out.saveDC !== "" && !("dcType" in rawVar)) out.dcType = "custom";
        if (out.saveDC !== "" && !("useOverride" in rawVar)) out.useOverride = true;
    }
    if (rawVar.multipliers && typeof rawVar.multipliers === "object") {
        out.multipliers = {};
        for (const k of ["criticalSuccess", "success", "failure", "criticalFailure"]) {
            if (k in rawVar.multipliers) out.multipliers[k] = String(rawVar.multipliers[k]);
        }
    }
    if (rawVar.persistentMultipliers && typeof rawVar.persistentMultipliers === "object") {
        out.persistentMultipliers = {};
        for (const k of ["criticalSuccess", "success", "failure", "criticalFailure"]) {
            if (k in rawVar.persistentMultipliers) out.persistentMultipliers[k] = String(rawVar.persistentMultipliers[k]);
        }
    }

    if ("useCustomDamage" in rawVar) out.useCustomDamage = !!rawVar.useCustomDamage;
    if ("baseDamage" in rawVar) {
        out.baseDamage = String(rawVar.baseDamage || "").trim();
        if (!("useCustomDamage" in rawVar) && out.baseDamage) out.useCustomDamage = true;
    }
    if ("scaleDamage" in rawVar) out.scaleDamage = String(rawVar.scaleDamage || "").trim();
    if ("scaleMode" in rawVar) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.scaleMode, rawVar.scaleMode);
        if (!mapped) errors.push(`Variant "${label}": invalid scaleMode "${rawVar.scaleMode}".`);
        else out.scaleMode = mapped;
    }
    if ("isAreaDamage" in rawVar) out.isAreaDamage = !!rawVar.isAreaDamage;

    if ("hazardDuration" in rawVar) out.hazardDuration = rawVar.hazardDuration === "" || rawVar.hazardDuration === null ? "" : Number(rawVar.hazardDuration);
    if ("isSustained" in rawVar) out.isSustained = !!rawVar.isSustained;
    if ("sustainRetrigger" in rawVar) {
        out.sustainRetrigger = !!rawVar.sustainRetrigger;
        if (out.sustainRetrigger && !("isSustained" in rawVar)) out.isSustained = true;
    }
    if ("terrainEffect" in rawVar) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.terrainEffect, rawVar.terrainEffect);
        if (!mapped) errors.push(`Variant "${label}": invalid terrainEffect "${rawVar.terrainEffect}".`);
        else out.terrainEffect = mapped;
    }
    if ("enemyBaseEffect" in rawVar) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.baseEffect, rawVar.enemyBaseEffect);
        if (!mapped) errors.push(`Variant "${label}": invalid enemyBaseEffect "${rawVar.enemyBaseEffect}".`);
        else out.enemyBaseEffect = mapped;
    }
    if ("allyBaseEffect" in rawVar) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.baseEffect, rawVar.allyBaseEffect);
        if (!mapped) errors.push(`Variant "${label}": invalid allyBaseEffect "${rawVar.allyBaseEffect}".`);
        else out.allyBaseEffect = mapped;
    }
    if ("gmNote" in rawVar) out.gmNote = String(rawVar.gmNote || "").trim();

    const rawVarRules = Array.isArray(rawVar.rules) ? rawVar.rules : (Array.isArray(rawVar.addRules) ? rawVar.addRules : null);
    if (rawVarRules) {
        out.rules = [];
        for (const r of rawVarRules) {
            out.rules.push(await normalizeAgentRule(r, warnings));
        }
    }

    return out;
}

async function configureItemViaAgent(docOrUuid, patch = {}, { dryRun = true } = {}) {
    const doc = await resolveAgentDocument(docOrUuid);
    const perm = canAgentConfigure(doc);
    if (!perm.allowed) return { ok: false, errors: [perm.reason] };
    if (!patch || typeof patch !== "object") return { ok: false, errors: ["Patch must be a plain object."] };

    const warnings = [];
    const errors = [];
    const existing = foundry.utils.deepClone(doc.flags?.[MODULE_ID] || {});
    const next = foundry.utils.deepClone(existing);

    const existingRules = Array.isArray(existing.rules) ? foundry.utils.deepClone(existing.rules) : Object.values(foundry.utils.deepClone(existing.rules || {}));
    const wizardRules = existingRules.filter(r => r.isWizardRule);
    let manualRules = existingRules.filter(r => !r.isWizardRule);

    // 1. Targeting mode (enforce mutual exclusivity when explicitly turned on)
    if ("provideTemplate" in patch) {
        next.provideTemplate = !!patch.provideTemplate;
        if (next.provideTemplate) { next.enableMultiTarget = false; next.tacticalDrawing = false; }
    }
    if ("enableMultiTarget" in patch) {
        next.enableMultiTarget = !!patch.enableMultiTarget;
        if (next.enableMultiTarget) { next.provideTemplate = false; next.tacticalDrawing = false; }
    }
    if ("tacticalDrawing" in patch) {
        next.tacticalDrawing = !!patch.tacticalDrawing;
        if (next.tacticalDrawing) { next.provideTemplate = false; next.enableMultiTarget = false; }
    }
    if ("templateType" in patch) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.templateType, patch.templateType);
        if (!mapped) errors.push(`Invalid templateType "${patch.templateType}".`);
        else {
            next.templateType = mapped;
            if (!("provideTemplate" in patch) && !next.provideTemplate) next.provideTemplate = true;
        }
    }
    if ("templateDistance" in patch) {
        const dist = Number(patch.templateDistance);
        if (isNaN(dist) || dist <= 0) errors.push(`Invalid templateDistance "${patch.templateDistance}".`);
        else next.templateDistance = dist;
    }
    if ("tacticalBlocks" in patch) next.tacticalBlocks = patch.tacticalBlocks === "" || patch.tacticalBlocks === null ? "" : Number(patch.tacticalBlocks);
    if ("excludeCaster" in patch) next.excludeCaster = !!patch.excludeCaster;
    if ("zoneHeight" in patch) next.zoneHeight = patch.zoneHeight === "" || patch.zoneHeight === null ? "" : Number(patch.zoneHeight);
    if ("useCustomColor" in patch) next.useCustomColor = !!patch.useCustomColor;
    if ("customColor" in patch) {
        next.customColor = String(patch.customColor);
        if (!("useCustomColor" in patch)) next.useCustomColor = true;
    }

    // 2. Saving throw & multipliers
    if ("useOverride" in patch) next.useOverride = !!patch.useOverride;
    if ("isBasicSave" in patch) next.isBasicSave = !!patch.isBasicSave;
    if ("saveType" in patch) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.saveType, patch.saveType);
        if (!mapped) errors.push(`Invalid saveType "${patch.saveType}".`);
        else {
            next.saveType = mapped;
            if (!("useOverride" in patch)) next.useOverride = true;
        }
    }
    if ("dcType" in patch) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.dcType, patch.dcType);
        if (!mapped) errors.push(`Invalid dcType "${patch.dcType}".`);
        else {
            next.dcType = mapped;
            if (!("useOverride" in patch)) next.useOverride = true;
        }
    }
    if ("saveDC" in patch) {
        next.saveDC = patch.saveDC === "" || patch.saveDC === null ? "" : Number(patch.saveDC);
        if (next.saveDC !== "" && !("dcType" in patch) && !next.dcType) next.dcType = "custom";
        if (next.saveDC !== "" && !("useOverride" in patch)) next.useOverride = true;
    }
    if (patch.multipliers && typeof patch.multipliers === "object") {
        next.multipliers = {
            criticalSuccess: "0", success: "0.5", failure: "1", criticalFailure: "2",
            ...(next.multipliers || {})
        };
        for (const k of ["criticalSuccess", "success", "failure", "criticalFailure"]) {
            if (k in patch.multipliers) next.multipliers[k] = String(patch.multipliers[k]);
        }
    }
    if (patch.persistentMultipliers && typeof patch.persistentMultipliers === "object") {
        next.persistentMultipliers = {
            criticalSuccess: "0", success: "0", failure: "1", criticalFailure: "2",
            ...(next.persistentMultipliers || {})
        };
        for (const k of ["criticalSuccess", "success", "failure", "criticalFailure"]) {
            if (k in patch.persistentMultipliers) next.persistentMultipliers[k] = String(patch.persistentMultipliers[k]);
        }
    }

    // 3. Damage overrides
    if ("useCustomDamage" in patch) next.useCustomDamage = !!patch.useCustomDamage;
    if ("isAreaDamage" in patch) next.isAreaDamage = !!patch.isAreaDamage;
    if (Array.isArray(patch.damageParts)) {
        const validDice = ["d4", "d6", "d8", "d10", "d12"];
        next.damageParts = patch.damageParts.map(p => ({
            dice: p.dice !== undefined ? String(p.dice) : "",
            die: validDice.includes(p.die) ? p.die : "d6",
            type: p.type ? String(p.type).toLowerCase() : ""
        }));
        next.baseDamage = next.damageParts
            .filter(p => p.dice && p.die)
            .map(p => `${p.dice}${p.die}${p.type ? `[${p.type}]` : ""}`)
            .join(" + ");
        if (!("useCustomDamage" in patch) && next.baseDamage) next.useCustomDamage = true;
    }
    if ("baseDamage" in patch) {
        next.baseDamage = String(patch.baseDamage || "").trim();
        if (!("useCustomDamage" in patch) && next.baseDamage) next.useCustomDamage = true;
    }
    if ("scaleDamage" in patch) next.scaleDamage = String(patch.scaleDamage || "").trim();
    if ("scaleMode" in patch) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.scaleMode, patch.scaleMode);
        if (!mapped) errors.push(`Invalid scaleMode "${patch.scaleMode}".`);
        else next.scaleMode = mapped;
    }

    // 4. Environment, alliance & disable switch
    if ("hazardDuration" in patch) next.hazardDuration = patch.hazardDuration === "" || patch.hazardDuration === null ? "" : Number(patch.hazardDuration);
    if ("isSustained" in patch) next.isSustained = !!patch.isSustained;
    if ("sustainRetrigger" in patch) {
        next.sustainRetrigger = !!patch.sustainRetrigger;
        if (next.sustainRetrigger && !("isSustained" in patch)) next.isSustained = true;
    }
    if ("terrainEffect" in patch) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.terrainEffect, patch.terrainEffect);
        if (!mapped) errors.push(`Invalid terrainEffect "${patch.terrainEffect}".`);
        else next.terrainEffect = mapped;
    }
    if ("enemyBaseEffect" in patch) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.baseEffect, patch.enemyBaseEffect);
        if (!mapped) errors.push(`Invalid enemyBaseEffect "${patch.enemyBaseEffect}".`);
        else next.enemyBaseEffect = mapped;
    }
    if ("allyBaseEffect" in patch) {
        const mapped = normalizeEnum(AER_AGENT_ALIASES.baseEffect, patch.allyBaseEffect);
        if (!mapped) errors.push(`Invalid allyBaseEffect "${patch.allyBaseEffect}".`);
        else next.allyBaseEffect = mapped;
    }
    if ("ignoreAoE" in patch) next.ignoreAoE = !!patch.ignoreAoE;
    if ("gmNote" in patch) next.gmNote = String(patch.gmNote || "").trim();

    // 5. Rules mutations (safe add/remove/replace)
    if (Array.isArray(patch.replaceRules)) {
        manualRules = [];
        for (const r of patch.replaceRules) {
            manualRules.push(await normalizeAgentRule(r, warnings));
        }
    }
    if (Array.isArray(patch.removeRules)) {
        for (const sel of patch.removeRules) {
            if (typeof sel === "number" || (sel && typeof sel.index === "number")) {
                const idx = typeof sel === "number" ? sel : sel.index;
                if (idx >= 0 && idx < manualRules.length) manualRules[idx] = null;
            } else if (sel && typeof sel === "object") {
                const ctx = sel.context ? normalizeEnum(AER_AGENT_ALIASES.ruleContext, sel.context) : null;
                const out = sel.outcome ? normalizeEnum(AER_AGENT_ALIASES.ruleOutcome, sel.outcome) : null;
                const cond = sel.conditionUuid ? (await resolveConditionReference(sel.conditionUuid)).value : null;
                manualRules = manualRules.filter(r => {
                    if (!r) return false;
                    const matchCtx = !ctx || r.context === ctx;
                    const matchOut = !out || r.outcome === out;
                    const matchCond = !cond || r.conditionUuid === cond;
                    return !(matchCtx && matchOut && matchCond);
                });
            }
        }
        manualRules = manualRules.filter(Boolean);
    }
    if (Array.isArray(patch.addRules)) {
        for (const raw of patch.addRules) {
            const rule = await normalizeAgentRule(raw, warnings);
            const dupIdx = manualRules.findIndex(r =>
                r.context === rule.context &&
                r.outcome === rule.outcome &&
                r.conditionUuid === rule.conditionUuid &&
                r.alliance === rule.alliance &&
                (r.trait || "") === (rule.trait || "") &&
                (r.damageFormula || "") === (rule.damageFormula || "") &&
                !!r.isPersistent === !!rule.isPersistent &&
                (r.customEffect?.name || "") === (rule.customEffect?.name || "") &&
                JSON.stringify(r.forcedMovement || null) === JSON.stringify(rule.forcedMovement || null) &&
                (r.note || "") === (rule.note || "")
            );
            if (dupIdx >= 0) {
                manualRules[dupIdx] = rule;
                warnings.push(`Updated existing matching rule for ${rule.context}/${rule.outcome}/${rule.conditionUuid || "effect"} instead of duplicating.`);
            } else {
                manualRules.push(rule);
            }
        }
    }

    if (patch.replaceRules || patch.removeRules || patch.addRules) {
        next.rules = [...manualRules, ...wizardRules];
    }

    // 5B. Variants mutations (replace / remove / add)
    let variants = Array.isArray(existing.variants)
        ? foundry.utils.deepClone(existing.variants)
        : Object.values(foundry.utils.deepClone(existing.variants || {}));
    let variantsTouched = false;

    const incomingReplace = Array.isArray(patch.replaceVariants) ? patch.replaceVariants : (Array.isArray(patch.variants) ? patch.variants : null);
    if (incomingReplace) {
        variants = [];
        for (const rv of incomingReplace) {
            const norm = await normalizeAgentVariant(rv, warnings, errors);
            if (norm) variants.push(norm);
        }
        variantsTouched = true;
    }
    if (Array.isArray(patch.removeVariants)) {
        const removeSet = new Set(patch.removeVariants.map(s => String(s).trim().toLowerCase()));
        variants = variants.filter(v => !removeSet.has(String(v.id || "").toLowerCase()) && !removeSet.has(String(v.label || "").toLowerCase()));
        variantsTouched = true;
    }
    if (Array.isArray(patch.addVariants)) {
        for (const rv of patch.addVariants) {
            const norm = await normalizeAgentVariant(rv, warnings, errors);
            if (!norm) continue;
            const dupIdx = variants.findIndex(v => v.id === norm.id || String(v.label).toLowerCase() === norm.label.toLowerCase());
            if (dupIdx >= 0) {
                variants[dupIdx] = norm;
                warnings.push(`Updated existing variant "${norm.label}" instead of duplicating.`);
            } else {
                variants.push(norm);
            }
        }
        variantsTouched = true;
    }
    if (variantsTouched) {
        next.variants = variants;
    }

    if (errors.length > 0) {
        return { ok: false, dryRun, errors, warnings };
    }

    // 6. Compute clean field-level diff for Jeeves's GM preview
    const allKeys = new Set([...Object.keys(existing), ...Object.keys(next)]);
    const diff = [];
    for (const key of allKeys) {
        const beforeVal = existing[key];
        const afterVal = next[key];
        if (JSON.stringify(beforeVal) !== JSON.stringify(afterVal)) {
            diff.push({ field: key, before: beforeVal ?? null, after: afterVal ?? null });
        }
    }

    if (diff.length === 0) {
        return { ok: true, dryRun, applied: false, diff: [], warnings, summary: `No changes needed for "${doc.name}".`, nextFlags: next };
    }

    if (!dryRun) {
        if (doc.documentName === "Macro") {
            const macroUpdate = {
                [`flags.${MODULE_ID}`]: next,
                type: "script",
                command: `// Managed by AoE Easy Resolve (Edit via the AoE Wizard button)\nconst self = (this?.documentName === "Macro") ? this : await fromUuid("${doc.uuid}");\ngame.modules.get("${MODULE_ID}")?.api?.triggerMacro(self);`
            };
            await doc.update(macroUpdate);
        } else {
            await doc.update({ [`flags.${MODULE_ID}`]: next });
        }
    }

    const summary = `${dryRun ? "Proposed" : "Applied"} ${diff.length} change(s) to "${doc.name}": ${diff.map(d => d.field).join(", ")}.`;
    return {
        ok: true,
        dryRun,
        applied: !dryRun,
        documentUuid: doc.uuid,
        documentName: doc.name,
        diff,
        warnings,
        summary,
        nextFlags: next
    };
}

async function resetItemViaAgent(docOrUuid, { dryRun = true } = {}) {
    const doc = await resolveAgentDocument(docOrUuid);
    const perm = canAgentConfigure(doc);
    if (!perm.allowed) return { ok: false, errors: [perm.reason] };

    const existing = foundry.utils.deepClone(doc.flags?.[MODULE_ID] || {});
    if (Object.keys(existing).length === 0) {
        return { ok: true, dryRun, applied: false, diff: [], summary: `"${doc.name}" already has no AoE Easy Resolve overrides.` };
    }

    const diff = Object.keys(existing).map(k => ({ field: k, before: existing[k], after: null }));
    if (!dryRun) {
        await doc.update({ [`flags.-=${MODULE_ID}`]: null });
    }
    return {
        ok: true,
        dryRun,
        applied: !dryRun,
        documentUuid: doc.uuid,
        documentName: doc.name,
        diff,
        summary: `${dryRun ? "Proposed resetting" : "Reset"} all AoE Easy Resolve overrides on "${doc.name}".`
    };
}
Hooks.once("setup", () => {
    const module = game.modules.get(MODULE_ID);

    module.api = {
        interceptors: {
            preRenderCard: [],
            preApplyDamage: []
        },
        getTokensInRegion: function(regionDoc, originItem = null, overrideElevation = null) {
            return getTokensInRegion(regionDoc, originItem, overrideElevation);
        },
        generateTemplateCard: async function(doc, cfg) {
            return await generateTemplateCard(doc, cfg);
        },

        createVisualBurst: function(doc, colorHex) {
            return createVisualBurst(doc, colorHex);
        },
        registerInterceptor: function(hookName, fn, priority = 500) {
            if (!this.interceptors[hookName]) return;
            this.interceptors[hookName].push({ fn, priority });
            this.interceptors[hookName].sort((a, b) => b.priority - a.priority);
        },

        registerExternalPresetHandler: function(moduleId, handlerFn) {
            if (!moduleId || typeof handlerFn !== "function") return;
            window.aoeEasyResolveExternalModules.set(moduleId, handlerFn);
        },

        getEffectiveFlags: function(doc, variantId = null) {
            return getEffectiveAoEFlags(doc, variantId);
        },

        runInterceptors: async function(hookName, payload) {
            if (!this.interceptors[hookName] || this.interceptors[hookName].length === 0) return payload;
            let currentPayload = payload;
            for (const interceptor of this.interceptors[hookName]) {
                try { 
                    currentPayload = await interceptor.fn(currentPayload); 
                } catch (err) { 
                    console.error(`AoE Easy Resolve | Interceptor crash:`, err); 
                }
            }
            return currentPayload;
        },

        updateTargetState: async function(messageId, tokenId, stateChanges) {
            console.log(`AoE Easy Resolve | Queue executing: Target Save for Token ${tokenId}`);
            const msg = game.messages.get(messageId);
            if (!msg) {
                console.error("AoE Easy Resolve | Target Update Failed: Could not find ChatMessage", messageId);
                return;
            }

            const nextFlags = foundry.utils.deepClone(msg.flags[MODULE_ID] || {});
            nextFlags.targets = nextFlags.targets || {};
            nextFlags.targets[tokenId] = { ...(nextFlags.targets[tokenId] || {}), ...stateChanges };

            let updatePayload = {
                content: await renderAoEChatCard(nextFlags, true)
            };
            for (const [key, val] of Object.entries(stateChanges)) {
                updatePayload[`flags.${MODULE_ID}.targets.${tokenId}.${key}`] = val;
            }

            await msg.update(updatePayload);
            console.log(`AoE Easy Resolve | Target Save UI Updated Successfully.`);
        },

        updateDamageState: async function(messageId, damageData) {
            console.log(`AoE Easy Resolve | Queue executing: Damage Roll Application`);
            const msg = game.messages.get(messageId);
            if (!msg) {
                console.error("AoE Easy Resolve | Damage Update Failed: Could not find ChatMessage", messageId);
                return;
            }

            let flagUpdates = {
                [`flags.${MODULE_ID}.damageJSON`]: damageData.damageJSON,
                [`flags.${MODULE_ID}.damageTotal`]: damageData.damageTotal,
                [`flags.${MODULE_ID}.damageBreakdown`]: damageData.damageBreakdown,
                [`flags.${MODULE_ID}.damageFormula`]: damageData.damageFormula,
                [`flags.${MODULE_ID}.damageTooltip`]: damageData.damageTooltip
            };

            const aoeData = msg.flags?.[MODULE_ID] || {};
            if (damageData.damageJSON && aoeData.targets) {
                try {
                    const pf2eDamageClass = CONFIG.Dice.rolls.find(r => r.name === "DamageRoll") || Roll;
                    const parsedRoll = pf2eDamageClass.fromJSON(damageData.damageJSON);
                    const rolledTypes = parsedRoll?.instances?.map(i => i.type).filter(Boolean) || [];
                    const rolledHasVitality = rolledTypes.includes("vitality");
                    const rolledHasVoid = rolledTypes.includes("void");
                    const rolledHasOther = rolledTypes.some(t => t !== "vitality" && t !== "void");

                    if (rolledHasVitality || rolledHasVoid) {
                        let originItem = null;
                        if (aoeData.originMessageId) {
                            const originMsg = game.messages.get(aoeData.originMessageId);
                            if (originMsg) originItem = originMsg.item;
                        }
                        if (!originItem && aoeData.itemUuid) {
                            originItem = await resolveOriginUuid(aoeData.itemUuid);
                        }

                        const thrallHelperActive = isThrallHelperActive();
                        const cardItemName = aoeData.itemName || originItem?.name || "";
                        const isBomb = thrallHelperActive && (cardItemName.includes("Necrotic Bomb") || cardItemName.includes("Necrotic Blast"));
                        const isHarm = thrallHelperActive && (originItem?.system?.slug === "harm" || cardItemName === "Harm");
                        const hasNativeMastery = !isBomb && !isHarm && !!aoeData.hasMasteryToggle;

                        if (!isBomb && !isHarm && !hasNativeMastery) {
                            const itemTraits = originItem?.system?.traits?.value || [];
                            const isHealingTrait = itemTraits.includes("healing");
                            const aoeFlags = getEffectiveAoEFlags(originItem, aoeData.variantId);
                            const enemyBaseEffect = aoeFlags.enemyBaseEffect || "standard";
                            const allyBaseEffect = aoeFlags.allyBaseEffect || "standard";
                            const casterAlliance = originItem?.actor?.alliance || "party";

                            for (const [tokenId, targetData] of Object.entries(aoeData.targets)) {
                                if (targetData.hasApplied) continue;
                                const token = canvas.tokens?.get(tokenId);
                                if (!token?.actor) continue;

                                const lifeState = getActorLifeState(token.actor);
                                let effectType = "standard";

                                if (isHealingTrait) {
                                    if (rolledHasVitality && !rolledHasVoid) effectType = lifeState.isConstruct ? "none" : (lifeState.isVoidHealing ? "damage" : "heal");
                                    else if (rolledHasVoid && !rolledHasVitality) effectType = lifeState.isConstruct ? "none" : (lifeState.isVoidHealing ? "heal" : "damage");
                                    else effectType = lifeState.isLiving ? "heal" : "none";
                                } else if (!rolledHasOther) {
                                    if (rolledHasVitality && !rolledHasVoid) effectType = lifeState.isVoidHealing ? "damage" : "none";
                                    else if (rolledHasVoid && !rolledHasVitality) effectType = lifeState.isLiving ? "damage" : "none";
                                }

                                const isAlly = token.actor.alliance === casterAlliance;
                                const forcedEffect = isAlly ? allyBaseEffect : enemyBaseEffect;
                                if (forcedEffect === "heal") effectType = "heal";
                                if (forcedEffect === "immune") effectType = "none";

                                flagUpdates[`flags.${MODULE_ID}.targets.${tokenId}.isHealing`] = effectType === "heal";
                                flagUpdates[`flags.${MODULE_ID}.targets.${tokenId}.isImmune`] = effectType === "none";
                            }
                        }
                    }
                } catch (e) {
                    console.warn("AoE Easy Resolve | Could not refresh vitality/void immunity from rolled damage:", e);
                }
            }

            const expandedUpdates = foundry.utils.expandObject(flagUpdates).flags?.[MODULE_ID] || {};
            const nextFlags = foundry.utils.mergeObject(foundry.utils.deepClone(aoeData), expandedUpdates, { inplace: false });
            flagUpdates.content = await renderAoEChatCard(nextFlags, true);

            await msg.update(flagUpdates);
            console.log(`AoE Easy Resolve | Damage Roll UI Updated Successfully.`);
        },

        triggerMacro: async function(macroOrUuid) {
            const macro = typeof macroOrUuid === "string" ? await fromUuid(macroOrUuid) : macroOrUuid;
            if (!macro) {
                return ui.notifications.error("AoE Easy Resolve | Could not locate Macro document.");
            }

            const flags = macro.flags?.[MODULE_ID] || {};
            const originDoc = wrapOriginDoc(macro);
            const castLevel = originDoc.actor?.level || 1;

            const finalDC = flags.useOverride ? getSystemSaveDC(originDoc, flags.dcType, flags.saveDC) : null;
            const finalType = flags.useOverride ? (flags.saveType || "reflex") : "reflex";

            if (!flags.provideTemplate && !flags.enableMultiTarget && !flags.tacticalDrawing) {
                ui.notifications.warn("AoE Easy Resolve | No targeting mode configured on this macro yet. Opening Wizard...");
                return AoEItemConfigApp.show(macro);
            }

            window.aoeEasyResolveCache = {
                item: originDoc,
                name: macro.name,
                dc: finalDC,
                type: finalType,
                hazardDuration: flags.hazardDuration || null,
                originMessageId: null,
                castLevel: castLevel
            };

            if (flags.enableMultiTarget) {
                const targets = Array.from(game.user.targets);
                if (targets.length === 0) {
                    window.aoeEasyResolveCache = null;
                    return ui.notifications.warn("AoE Easy Resolve | You must target tokens on the canvas first!");
                }
                await generateTemplateCard(null, {
                    itemName: macro.name,
                    saveType: finalType,
                    saveDC: finalDC,
                    isBasicSave: flags.isBasicSave ?? true,
                    originItem: originDoc,
                    hazardDamage: flags.hazardDamage || null,
                    hazardDuration: flags.hazardDuration || null,
                    originMessageId: null,
                    castLevel: castLevel,
                    preselectedTargets: targets
                });
                return;
            }

            if (flags.tacticalDrawing) {
                const parsedBlocks = parseInt(flags.tacticalBlocks);
                if (!isNaN(parsedBlocks) && parsedBlocks > 0) {
                    startTacticalStampMode(originDoc, flags, castLevel);
                } else {
                    canvas.regions.activate();
                    setTimeout(() => {
                        if (typeof ui.controls?.initialize === "function") {
                            ui.controls.initialize({ control: "regions", tool: "grid" });
                        }
                    }, 100);
                    ui.notifications.info("AoE Easy Resolve | Click grid squares to paint the AoE, then double-click to finish.");
                }
                return;
            }

            if (flags.provideTemplate) {
                const rawShape = flags.templateType || "circle";
                const shapeMap = { circle: "burst", burst: "burst", cone: "cone", ray: "line", line: "line", emanation: "emanation" };
                const shapeType = shapeMap[rawShape] || "burst";
                const targetDistance = flags.templateDistance || 15;

                await ChatMessage.create({
                    speaker: ChatMessage.getSpeaker(),
                    whisper: [game.user.id],
                    content: `<div class="aer-macro-launcher">@Template[type:${shapeType}|distance:${targetDistance}]</div>`,
                    flags: {
                        [MODULE_ID]: {
                            isMacroLauncher: true,
                            macroUuid: macro.uuid
                        }
                    }
                });
            }
        },

        handleRegionEvent: async (regionEvent, originItemUuid) => {
            if (!game.user.isGM) return;
            const activeGM = game.users.activeGM;
            if (activeGM && game.user.id !== activeGM.id) return;

            const tokenDoc = regionEvent.data?.token || regionEvent.token;
            if (!tokenDoc || !tokenDoc.actor) return;

            const regionDoc = regionEvent.region || regionEvent.data?.region;
            if (!regionDoc) return;

            if (!window.aoeEasyResolveSpawnImmunity) window.aoeEasyResolveSpawnImmunity = {};
            const localSpawnTime = window.aoeEasyResolveSpawnImmunity[regionDoc.id];

            if (localSpawnTime && (Date.now() - localSpawnTime < 1500)) return;
            if (!localSpawnTime && (Date.now() - (regionDoc._stats?.createdTime || 0) < 5000)) return;

            let moduleContext = regionEvent.name;
            if (moduleContext === "tokenTurnStart") moduleContext = "turnStart";
            if (moduleContext === "tokenTurnEnd") moduleContext = "turnEnd";
            if (["tokenMoveIn", "tokenMoveOut", "tokenMove", "tokenMoveWithin"].includes(moduleContext)) moduleContext = "tokenMove";
            
            let debounceContext = (moduleContext === "tokenEnter" || moduleContext === "tokenMove") ? "movement" : moduleContext;
            const debounceKey = `${tokenDoc.id}-${regionDoc.id}-${debounceContext}`;

            const now = Date.now();
            const lastFire = window.aoeEasyResolveDebounce[debounceKey] || 0;
            if (now - lastFire < 2500) {
                return;
            }

            window.aoeEasyResolveDebounce[debounceKey] = now;

            if (moduleContext === "tokenExit") {
                const effectsToDelete = tokenDoc.actor.items.filter(i =>
                    (i.type === "effect" || i.type === "condition") &&
                    i.getFlag(MODULE_ID, "originRegion") === regionDoc.id
                ).map(i => i.id);

                if (effectsToDelete.length > 0) {
                    try { 
                        await tokenDoc.actor.deleteEmbeddedDocuments("Item", effectsToDelete); 
                    } catch(e) {}
                }
            }

            const originItem = await resolveOriginUuid(originItemUuid);
            if (!originItem) return;
            
            const variantId = regionDoc.getFlag(MODULE_ID, "variantId") || null;
            await executeEffectRules(
                [{ actor: tokenDoc.actor, id: tokenDoc.id, document: tokenDoc }],
                moduleContext,
                "always",
                originItem,
                originItem.actor,
                regionDoc,
                { variantId, originPoint: getRegionOriginPoint(regionDoc, originItem) }
            );
        },

        agent: {
            getSchema: () => getAgentSchema(),
            inspectItem: (docOrUuid) => inspectItemForAgent(docOrUuid),
            previewConfig: (docOrUuid, patch) => configureItemViaAgent(docOrUuid, patch, { dryRun: true }),
            configureItem: (docOrUuid, patch, options = { dryRun: true }) => configureItemViaAgent(docOrUuid, patch, options),
            resetItem: (docOrUuid, options = { dryRun: true }) => resetItemViaAgent(docOrUuid, options),
            findActorItems: async (actorOrUuid, query = "") => {
                const actor = typeof actorOrUuid === "string" ? await fromUuid(actorOrUuid) : actorOrUuid;
                if (!actor?.items) return [];
                const q = String(query || "").trim().toLowerCase();
                return actor.items
                    .filter(i => ["spell", "feat", "action", "consumable", "weapon", "equipment", "melee"].includes(i.type))
                    .filter(i => !q || i.name.toLowerCase().includes(q) || (i.slug || "").includes(q))
                    .map(i => ({
                        uuid: i.uuid,
                        id: i.id,
                        name: i.name,
                        type: i.type,
                        isConfigured: !!(i.flags?.[MODULE_ID] && Object.keys(i.flags[MODULE_ID]).length > 0)
                    }));
            }
        }
    };
});

Hooks.on("preCreateChatMessage", (message, data, options, userId) => {
    if (game.settings.get(MODULE_ID, "disableAutomation")) return;
    const sysFlags = getSystemFlags(message);

    if (window.aoeEasyResolveRollingDamage && (message.isAuthor || userId === game.user.id)) {
        const isDamageRoll = message.rolls?.some(r => r.constructor?.name === "DamageRoll") || (sysFlags.context?.type || "").includes("damage");
        if (isDamageRoll) {
            window.aoeEasyResolveDamageRollData = {
                rolls: message.rolls,
                flags: message.flags
            };
            return false;
        }
    }

    if (window.aoeEasyResolveApplying?.isApplying && (message.isAuthor || userId === game.user.id)) {
        const isNotRoll = !message.rolls?.length;
        const isDamageTaken = isNotRoll && (
            !!window.aoeEasyResolveApplying.capturingDamage ||
            sysFlags.context?.type === "damage-taken" ||
            !!sysFlags.appliedDamage
        );
        if (isDamageTaken) {
            const tokenId = window.aoeEasyResolveApplying.activeTokenId || message.speaker?.token;
            const token = canvas.tokens.get(tokenId);

            const parsedIwrData = parsePf2eIWR(message);
            const fullHtml = (message.flavor || "") + " " + (message.content || "");
            const decodedHtml = fullHtml.replace(/&quot;/g, '"');

            let appliedDmg = sysFlags.appliedDamage;
            let valTotal = 0;

            if (appliedDmg && (appliedDmg.damage !== undefined || appliedDmg.amount !== undefined)) {
                valTotal = parseInt(appliedDmg.damage || appliedDmg.amount) || 0;
            }
            if (valTotal === 0 && decodedHtml) {
                let cleanText = decodedHtml.replace(/<[^>]*>?/gm, ' ').trim();
                let textMatch = cleanText.match(/(?:damaged for|healed|takes|restored|healing|applied|recovered|loses|hit for)[^\d]*(\d+)/i) || cleanText.match(/(\d+)\s*(?:HP|Damage|DMG|Heal|Healing|applied|points)/i);
                if (textMatch) valTotal = parseInt(textMatch[1], 10);
            }
            
            let isHeal = appliedDmg ? !!appliedDmg.isHealing : false;
            let mitTotal = 0;
            let mitRegex = /(?:reduced by|resist|absorb|shield block|mitigat)[^\d]*(\d+)/ig;
            let mitMatch;
            while ((mitMatch = mitRegex.exec(decodedHtml)) !== null) mitTotal += parseInt(mitMatch[1]);

            let isKill = /(?:unconscious|dying|dead|destroyed|kill)/i.test(decodedHtml);
            if (appliedDmg && appliedDmg.updates) {
                appliedDmg.updates.forEach(u => { 
                    if (u.path?.includes("hp.value") && parseInt(u.value) <= 0) isKill = true; 
                });
            }

            window.aoeEasyResolveApplying.receipt.push({
                tokenId: tokenId,
                speaker: message.speaker,
                img: token ? token.document.texture.src : "icons/svg/mystery-man.svg",
                flavor: message.flavor,
                content: message.content,
                saveNote: window.aoeEasyResolveApplying.activeSaveNote || "",
                iwr: parsedIwrData.strings,
                iwrEntries: parsedIwrData.entries,
                otherUpdates: parsedIwrData.otherUpdates,
                forensics: { valueTotal: valTotal, isHealing: isHeal, mitigatedTotal: mitTotal, isKill: isKill }
            });
            return false;
        }
    }
});

// --- HELPER FUNCTIONS ---
function compileHeightenedDamage(item, baseDmg, scaleDmg, scaleMode, castLevel) {
    let formula = baseDmg || "0";
    if (!scaleDmg || scaleMode === "none" || !item || !item.actor) return formula;

    const actor = item.actor;
    let multiplier = 0;

    if (scaleMode === "spellRank") {
        const baseRank = item.system?.level?.value || 1;
        const actualRank = parseInt(castLevel) || baseRank;
        multiplier = Math.max(0, actualRank - baseRank);
    } else if (scaleMode === "actorLevel") {
        multiplier = parseInt(actor.level ?? actor.system?.details?.level?.value ?? 0) || 0;
    } else if (scaleMode === "cantrip") {
        const lvl = parseInt(actor.level ?? actor.system?.details?.level?.value ?? 0) || 1;
        multiplier = Math.max(0, Math.ceil(lvl / 2) - 1);
    }

    if (multiplier > 0) {
        formula = `${formula} + (${multiplier} * (${scaleDmg}))`;
    }
    return formula;
}

function getUnadjustedDos(total, dc, d20) {
    if (dc === undefined || dc === null) return undefined;
    let dos = 1;
    if (total >= dc + 10) dos = 3;
    else if (total <= dc - 10) dos = 0;
    else if (total >= dc) dos = 2;

    if (d20 === 20) dos = Math.min(dos + 1, 3);
    else if (d20 === 1) dos = Math.max(dos - 1, 0);

    return dos;
}

function buildRollTooltip(actor, saveType, rollResult, d20, modifier) {
    const modSign = modifier >= 0 ? "+" : "-";
    let fallback = `(${d20} ${modSign} ${Math.abs(modifier)})`;
    try {
        let rawMods = actor?.saves?.[saveType]?.modifiers || [];

        if (Array.isArray(rawMods) && rawMods.length > 0) {
            const activeMods = rawMods
                .filter(m => m.enabled && !m.ignored)
                .map(m => `${m.label} ${m.modifier >= 0 ? '+' : ''}${m.modifier}`);

            const baseSum = rawMods.filter(m => m.enabled && !m.ignored).reduce((acc, m) => acc + m.modifier, 0);
            if (baseSum !== modifier) {
                const diff = modifier - baseSum;
                activeMods.push(`Situational ${diff >= 0 ? '+' : ''}${diff}`);
            }

            if (activeMods.length > 0) {
                return `d20: ${d20} | ${activeMods.join(', ')}`;
            }
        }
    } catch (e) {
        console.warn("AoE Easy Resolve | Failed to extract native modifiers for tooltip.", e);
    }
    return fallback;
}
function resolveCastRank(item, msg = null) {
    const origin = msg ? getSystemFlags(msg).origin : null;
    const fromMsg = parseInt(origin?.castRank ?? origin?.castLevel, 10);
    if (Number.isFinite(fromMsg) && fromMsg > 0) return fromMsg;
    if (item?.rank) return item.rank;
    const baseRank = item?.system?.level?.value || 1;
    const traits = item?.system?.traits?.value || [];
    if (traits.includes("focus") && item?.actor?.level) {
        return Math.max(baseRank, Math.ceil(item.actor.level / 2));
    }
    return baseRank;
}
function getSystemSaveDC(item, dcType, customDC) {
    if (!item || !item.actor) return parseInt(customDC) || null;
    const actor = item.actor;

    if (!dcType || dcType === "custom") return parseInt(customDC) || null;

    let maxClassDC = 0;
    let maxSpellDC = 0;

    if (actor.system?.attributes?.classDC?.value) {
        let val = parseInt(actor.system.attributes.classDC.value) || 0;
        if (val > maxClassDC) maxClassDC = val;
    }
    if (actor.classDC?.dc?.value) {
        let val = parseInt(actor.classDC.dc.value) || 0;
        if (val > maxClassDC) maxClassDC = val;
    }
    if (actor.classDCs) {
        for (let key in actor.classDCs) {
            let val = parseInt(actor.classDCs[key]?.dc?.value) || 0;
            if (val > maxClassDC) maxClassDC = val;
        }
    }

    if (actor.spellcasting) {
        let scEntries = [];
        if (Array.isArray(actor.spellcasting)) scEntries = actor.spellcasting;
        else if (actor.spellcasting.contents) scEntries = actor.spellcasting.contents;
        else if (typeof actor.spellcasting.values === 'function') scEntries = Array.from(actor.spellcasting.values());
        else scEntries = Object.values(actor.spellcasting);

        scEntries.forEach(sc => {
            let val = parseInt(sc.statistic?.dc?.value || sc.system?.spelldc?.dc) || 0;
            if (val > maxSpellDC) maxSpellDC = val;
        });
    }

    let highestDC = maxClassDC > maxSpellDC ? maxClassDC : maxSpellDC;
    const fallbackLevel = 10 + parseInt(actor.level ?? actor.system?.details?.level?.value ?? 0);

    if (dcType === "spell") return maxSpellDC > 0 ? maxSpellDC : fallbackLevel;
    if (dcType === "class") return maxClassDC > 0 ? maxClassDC : fallbackLevel;
    if (dcType === "highest") return highestDC > 0 ? highestDC : fallbackLevel;

    return parseInt(customDC) || null;
}

function getActorLifeState(actor) {
    if (!actor) return { isVoidHealing: false, isConstruct: false, isLiving: true };
    const traits = actor.system?.traits?.value || [];
    const hasTrait = (t) => traits.includes(t) || actor.traits?.has?.(t);
    const mode = actor.modeOfBeing;
    const isUndead = mode === "undead" || hasTrait("undead");
    const isVoidHealing = !!(
        actor.system?.attributes?.hp?.negativeHealing ||
        actor.system?.attributes?.hp?.voidHealing ||
        actor.attributes?.hp?.negativeHealing ||
        isUndead ||
        hasTrait("void-healing")
    );
    const isConstruct = mode ? mode === "construct" : (hasTrait("construct") && !hasTrait("living") && !isVoidHealing);
    const isLiving = !isVoidHealing && !isConstruct;
    return { isVoidHealing, isConstruct, isLiving };
}

function isThrallHelperActive() {
    return !!game.modules.get("necromancer-thrall-helper")?.active;
}

function hasMasteryOfLifeAndDeath(actor) {
    if (!actor?.items) return false;
    return actor.items.some(i =>
        i.slug === "mastery-of-life-and-death" ||
        i.system?.slug === "mastery-of-life-and-death" ||
        i.name?.toLowerCase().includes("mastery of life and death")
    );
}

function titleCaseLabel(str) {
    if (!str) return "Untyped";
    return String(str)
        .replace(/[-_]/g, " ")
        .replace(/\b\w/g, c => c.toUpperCase());
}

function parsePf2eIWR(message) {
    const entries = [];
    const seen = new Set();
    const otherUpdates = [];

    const pushEntry = (rawCategory, rawType, rawAdjustment) => {
        const catLower = String(rawCategory || "").toLowerCase();
        let category = "other";
        if (catLower.includes("immun")) category = "immunity";
        else if (catLower.includes("weak")) category = "weakness";
        else if (catLower.includes("resist")) category = "resistance";

        const typeLabel = titleCaseLabel(rawType || "General");
        const num = (rawAdjustment !== undefined && rawAdjustment !== null && rawAdjustment !== "")
            ? Number(rawAdjustment)
            : NaN;

        let adjustment = null;
        if (Number.isFinite(num)) {
            if (category === "weakness") adjustment = Math.abs(num);
            else if (category === "resistance" || category === "immunity") adjustment = -Math.abs(num);
            else adjustment = num;
        }

        const dedupeKey = `${category}|${typeLabel.toLowerCase()}|${adjustment}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);

        const categoryLabel = category === "immunity" ? "Immunity"
            : category === "weakness" ? "Weakness"
            : category === "resistance" ? "Resistance"
            : titleCaseLabel(rawCategory || "Modifier");

        const signedDisplay = adjustment === null
            ? "Immune"
            : (adjustment > 0 ? `+${adjustment}` : `${adjustment}`);

        entries.push({
            category,
            categoryLabel,
            typeLabel,
            adjustment,
            signedDisplay,
            isIncrease: adjustment !== null && adjustment > 0
        });
    };

    // 1. Structured system flag (pf2e or sf2e)
    const sysFlags = getSystemFlags(message);
    const flagIwr = sysFlags.appliedDamage?.iwr;
    if (Array.isArray(flagIwr)) {
        for (const item of flagIwr) {
            if (item.ignored === true) continue;
            pushEntry(item.category, item.type || item.damageType, item.adjustment ?? item.value ?? item.amount);
        }
    }

    // 2. Structured data-applications JSON embedded in PF2e damage-taken HTML
    const fullHtml = (message.flavor || "") + " " + (message.content || "");
    const decodedHtml = fullHtml
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");

    if (entries.length === 0) {
        const appAttrRegex = /data-applications\s*=\s*(?:"(\[[\s\S]*?\])"|'(\[[\s\S]*?\])')/gi;
        let match;
        while ((match = appAttrRegex.exec(decodedHtml)) !== null) {
            const rawJson = match[1] || match[2];
            try {
                const parsed = JSON.parse(rawJson);
                if (Array.isArray(parsed)) {
                    for (const item of parsed) {
                        if (item.ignored === true) continue;
                        pushEntry(
                            item.category || item.kind,
                            item.type || item.damageType || item.label,
                            item.adjustment ?? item.value ?? item.amount ?? item.reduced ?? item.magnitude
                        );
                    }
                }
            } catch (e) {}
        }
    }

    // 3. Regex fallback if PF2e changed markup
    if (entries.length === 0) {
        const jsonMatches = decodedHtml.match(/\{[^{}]*(?:resist|weak|immun)[^{}]*\}/gi);
        if (jsonMatches) {
            for (const obj of jsonMatches) {
                const catMatch = obj.match(/"category"\s*:\s*"([^"]+)"/i)?.[1];
                const typeMatch = obj.match(/"(?:type|damageType)"\s*:\s*"([^"]+)"/i)?.[1];
                const numMatch = obj.match(/"(?:adjustment|value|amount|ignored|reduced|magnitude)"\s*:\s*"?(-?\d+)"?/i)?.[1];
                if (catMatch || typeMatch) {
                    const fallbackCat = catMatch || (/resist|weak|immun/i.test(typeMatch || "") ? typeMatch : "other");
                    pushEntry(fallbackCat, typeMatch === fallbackCat ? "" : typeMatch, numMatch);
                }
            }
        }
    }

    // 4. Plain-text tooltip fallback (e.g., "Weakness: area damage (+3)", "Resistance: physical (-6)")
    if (entries.length === 0) {
        const plainText = decodedHtml.replace(/<[^>]*>/g, "\n");
        const lineRegex = /\b(Immunity|Weakness|Resistance)\s*(?::\s*|\s+)([a-zA-Z][a-zA-Z0-9\s,-]*?)(?:\s*\(\s*([+-]?\d+)\s*\)|\s+([+-]?\d+))(?=\s|$|\n|<)/gi;
        let m;
        while ((m = lineRegex.exec(plainText)) !== null) {
            pushEntry(m[1], m[2].trim(), m[3] ?? m[4]);
        }
    }

    // Sort in PF2e PEMDAS order: Immunity -> Weakness -> Resistance -> Other
    const order = { immunity: 0, weakness: 1, resistance: 2, other: 3 };
    entries.sort((a, b) => (order[a.category] ?? 3) - (order[b.category] ?? 3));

    // Capture non-HP updates (e.g., Shield HP, Stamina) from appliedDamage.updates
    const updates = sysFlags.appliedDamage?.updates;
    if (Array.isArray(updates)) {
        for (const u of updates) {
            const path = String(u.path || "");
            if (!path || path.includes("hp.value") || path.includes("hp.temp")) continue;
            const label = path.includes("shield") ? "Shield HP Update"
                : path.includes("sp") ? "Stamina Update"
                : path.split(".").slice(-2).join(".");
            otherUpdates.push({ label, value: `${u.value}` });
        }
    }

    const strings = entries.map(e =>
        e.adjustment === null
            ? `${e.categoryLabel}: ${e.typeLabel}`
            : `${e.categoryLabel}: ${e.typeLabel} (${e.signedDisplay})`
    );

    return { entries, strings, otherUpdates };
}

function extractRolledInstances(pf2eDamageRoll) {
    if (!pf2eDamageRoll?.instances?.length) return [];
    return pf2eDamageRoll.instances.map(inst => {
        const isPersistent = !!(inst.persistent || inst.category === "persistent" || inst.options?.has?.("persistent") || inst.options?.includes?.("persistent"));
        const isPrecision = !!(inst.category === "precision" || inst.options?.has?.("precision") || inst.options?.includes?.("precision"));
        const rawType = inst.type || "untyped";
        const diceRolls = [];
        inst.dice?.forEach(d => {
            if (d.results?.length) diceRolls.push(`[${d.results.map(r => r.result).join(", ")}]`);
        });
        return {
            type: rawType,
            typeLabel: titleCaseLabel(rawType),
            isPersistent,
            isPrecision,
            formula: inst.formula || inst.head?.expression || `${inst.total ?? 0}`,
            diceText: diceRolls.join(" "),
            total: inst.total ?? 0,
            displayTotal: isPersistent ? (inst.head?.expression || `${inst.total ?? 0}`) : `${inst.total ?? 0}`
        };
    });
}

function getClientReceiptPermissions(tokenId, fallbackRecord = null) {
    if (game.user.isGM) {
        return { showIcon: true, showFull: true, canPopout: true, maskRowText: false };
    }

    const tokenDoc = resolveSceneTokenDoc(tokenId);
    const isOwned = !!(tokenDoc?.actor?.isOwner);
    const isParty = !!(fallbackRecord?.isParty || isFriendlyOrOwnedToken(tokenDoc));

    const mode = game.settings.get(MODULE_ID, "playerBreakdownMode") || "pf2e";
    const maskMode = game.settings.get(MODULE_ID, "maskEnemyDamageText") || "never";
    let pf2eShowBreakdowns = false;
    let pf2eShowResults = true;
    try { pf2eShowBreakdowns = !!game.settings.get(game.system.id, "metagame_showBreakdowns"); } catch (e) {
        try { pf2eShowBreakdowns = !!game.settings.get("pf2e", "metagame_showBreakdowns"); } catch (e2) {}
    }
    try { pf2eShowResults = !!game.settings.get(game.system.id, "metagame_showResults"); } catch (e) {
        try { pf2eShowResults = !!game.settings.get("pf2e", "metagame_showResults"); } catch (e2) {}
    }

    let showIcon = true;
    let showFull = false;
    let canPopout = false;

    if (mode === "gmOnly") {
        showIcon = false;
    } else if (mode === "showAll") {
        showIcon = true;
        showFull = true;
        canPopout = true;
    } else if (mode === "hideEnemies") {
        showIcon = isOwned;
        showFull = isOwned;
        canPopout = isOwned;
    } else if (mode === "public") {
        showIcon = true;
        showFull = isOwned;
        canPopout = isOwned;
    } else {
        // "pf2e" - mirror PF2e metagame_showBreakdowns
        showFull = isOwned || pf2eShowBreakdowns;
        canPopout = showFull;
        showIcon = true;
    }

    let maskRowText = false;
    if (!isOwned && !isParty) {
        if (maskMode === "always") maskRowText = true;
        else if (maskMode === "pf2e" && !pf2eShowResults) maskRowText = true;
    }

    return { showIcon, showFull, canPopout, maskRowText };
}

function resolveSceneTokenDoc(tokenId) {
    if (!tokenId) return null;
    return canvas.scene?.tokens?.get(tokenId) || canvas.tokens?.get(tokenId)?.document || null;
}

function isFriendlyOrOwnedToken(tokenOrDoc) {
    if (!tokenOrDoc) return false;
    const tokenDoc = tokenOrDoc.document || tokenOrDoc;
    const actor = tokenOrDoc.actor || tokenDoc?.actor;
    const friendlyDisp = CONST.TOKEN_DISPOSITIONS?.FRIENDLY ?? 1;
    const hostileDisp = CONST.TOKEN_DISPOSITIONS?.HOSTILE ?? -1;

    if (tokenDoc?.disposition === friendlyDisp) return true;
    if (!actor) return false;
    if (actor.isOwner || actor.hasPlayerOwner) return true;

    const alliance = actor.alliance ?? actor.system?.details?.alliance;
    if (alliance === "party") return true;
    if (["character", "familiar"].includes(actor.type) && alliance !== "opposition" && tokenDoc?.disposition !== hostileDisp) {
        return true;
    }
    return false;
}

function shouldMaskEnemyName(tokenId, fallbackRecord = null) {
    if (game.user.isGM) return false;
    const mode = game.settings.get(MODULE_ID, "hideEnemyNames") || "never";
    if (mode === "never") return false;

    if (fallbackRecord?.isParty) return false;

    const tokenDoc = resolveSceneTokenDoc(tokenId);
    if (tokenDoc && isFriendlyOrOwnedToken(tokenDoc)) return false;

    if (mode === "always") return true;
    if (mode === "token") {
        if (!tokenDoc) return false;
        const modes = CONST.TOKEN_DISPLAY_MODES || { HOVER: 30, ALWAYS: 50 };
        return tokenDoc.displayName !== modes.HOVER && tokenDoc.displayName !== modes.ALWAYS;
    }
    return false;
}

function getEnemySaveVisibility(tokenId, fallbackRecord = null) {
    if (game.user.isGM) return "full";
    const mode = game.settings.get(MODULE_ID, "hideEnemySaveRolls") || "never";
    if (mode === "never") return "full";

    if (fallbackRecord?.isParty) return "full";

    const tokenDoc = resolveSceneTokenDoc(tokenId);
    if (tokenDoc && isFriendlyOrOwnedToken(tokenDoc)) return "full";

    if (mode === "hideAll") return "hideAll";
    if (mode === "hideBreakdown") return "hideBreakdown";
    if (mode === "pf2e") {
        let showBreakdowns = false;
        try { showBreakdowns = !!game.settings.get(game.system.id, "metagame_showBreakdowns"); } catch (e) {
            try { showBreakdowns = !!game.settings.get("pf2e", "metagame_showBreakdowns"); } catch (e2) {}
        }
        return showBreakdowns ? "full" : "hideBreakdown";
    }
    return "full";
}

function buildHoverTooltipHtml(record, showFull, canPopout) {
    if (!record) return "";
    const rows = [];

    if (record.baseBreakdown || record.baseTotal !== null) {
        rows.push(`<div class="aer-hl-row"><span class="aer-hl-label">Rolled</span><span class="aer-hl-val">${record.baseBreakdown || record.baseTotal}</span></div>`);
    }

    if (record.saveSummary) {
        const rightVal = (record.mode === "damage" && record.scaledSubtotal !== null) ? `${record.scaledSubtotal}` : "";
        rows.push(`<div class="aer-hl-row"><span class="aer-hl-label">${record.saveSummary}</span>${rightVal ? `<span class="aer-hl-val">${rightVal}</span>` : ""}</div>`);
    }

    if (showFull) {
        if (record.iwrEntries?.length > 0) {
            const iwrLines = record.iwrEntries.map(e =>
                `<div class="aer-hl-row"><span>${e.categoryLabel} (${e.typeLabel})</span><span class="aer-hl-val">${e.signedDisplay}</span></div>`
            ).join("");
            rows.push(`<div class="aer-hl-iwr">${iwrLines}</div>`);
        }

        if ((record.tempDelta || 0) < 0) {
            rows.push(`<div class="aer-hl-row"><span class="aer-hl-label">Absorbed (Temp HP)</span><span class="aer-hl-val">${record.tempDelta}</span></div>`);
        }

        if ((record.reconciliationDelta || 0) !== 0) {
            const sign = record.reconciliationDelta > 0 ? `+${record.reconciliationDelta}` : `${record.reconciliationDelta}`;
            rows.push(`<div class="aer-hl-row"><span class="aer-hl-label">Other Modifiers</span><span class="aer-hl-val">${sign}</span></div>`);
        }

        if (record.finalSummary) {
            rows.push(`<hr class="aer-hl-hr"><div class="aer-hl-row"><span class="aer-hl-label">Final</span><span class="aer-hl-val">${record.finalSummary}</span></div>`);
        }
    }

    if (record.appliedPersistent?.length > 0) {
        const pList = record.appliedPersistent.map(p => `${p.formula} ${p.type}`).join(", ");
        rows.push(`<div class="aer-hl-row"><span class="aer-hl-label">Persistent</span><span class="aer-hl-val">${pList}</span></div>`);
    }

    if (record.appliedConditions?.length > 0) {
        const cleanConds = record.appliedConditions.map(c => c.replace(/<[^>]*>/g, "").trim()).join(", ");
        rows.push(`<div class="aer-hl-row"><span class="aer-hl-label">Effects</span><span class="aer-hl-val">${cleanConds}</span></div>`);
    }

    if (canPopout) {
        rows.push(`<div class="aer-hl-foot">Click for step-by-step math audit</div>`);
    }

    return `<div class="aer-hover-ledger">${rows.join("")}</div>`;
}

function formatTargetsData(targetsObj) {
    const dosMap = {
        "criticalSuccess": { label: "Crit Success", color: "#2ecc71" },
        "success": { label: "Success", color: "#60a5fa" },
        "failure": { label: "Failure", color: "#f59e0b" },
        "criticalFailure": { label: "Crit Failure", color: "#ff5c5c" }
    };

    return Object.values(targetsObj || {}).map(t => {
        let displayData = { ...t };
        if (t.degreeOfSuccess) {
            displayData.dosColor = dosMap[t.degreeOfSuccess]?.color || "#000000";
            displayData.dosLabel = dosMap[t.degreeOfSuccess]?.label || t.degreeOfSuccess;
        }
        if (t.unadjustedDegreeOfSuccess) {
            displayData.unadjustedDosLabel = dosMap[t.unadjustedDegreeOfSuccess]?.label || t.unadjustedDegreeOfSuccess;
            displayData.showUnadjusted = t.degreeOfSuccess !== t.unadjustedDegreeOfSuccess;
        }
        return displayData;
    }).sort((a, b) => a.name.localeCompare(b.name));
}

async function renderAoEChatCard(aoeData, isGM = game.user.isGM) {
    const templatePath = `modules/${MODULE_ID}/templates/chat-card.hbs`;
    const rawSave = aoeData.saveType || "reflex";
    const formattedSaveType = rawSave.charAt(0).toUpperCase() + rawSave.slice(1);
    return await renderHBS(templatePath, {
        targets: formatTargetsData(aoeData.targets),
        itemName: aoeData.itemName,
        saveType: formattedSaveType,
        saveDC: aoeData.saveDC,
        noSave: !!aoeData.noSave,
        pendingReview: !!aoeData.pendingReview,
        gmNote: aoeData.gmNote || null,
        templateId: aoeData.templateId || null,
        damageTotal: aoeData.damageTotal !== undefined ? aoeData.damageTotal : null,
        damageBreakdown: aoeData.damageBreakdown ?? null,
        damageFormula: aoeData.damageFormula ?? null,
        damageTooltip: aoeData.damageTooltip ?? null,
        isGM: isGM
    });
}

async function generateReactiveSaveCard(tokenDoc, originItem, regionDoc, customHazardDamage = null, variantId = null) {
    const resolvedVariantId = variantId || regionDoc?.getFlag(MODULE_ID, "variantId") || null;
    const flags = getEffectiveAoEFlags(originItem, resolvedVariantId);
    const regionFlags = regionDoc?.flags?.[MODULE_ID] || {};

    let saveType = flags.useOverride ? flags.saveType : originItem.system?.defense?.save?.statistic;
    if (!saveType) saveType = "reflex";

    let saveDC = regionFlags.saveDC || null;
    if (!saveDC) {
        saveDC = flags.useOverride 
            ? getSystemSaveDC(originItem, flags.dcType, flags.saveDC) 
            : (originItem.system?.defense?.save?.dc?.value || getSystemSaveDC(originItem, "highest"));
    }

    const isBasicSave = flags.useOverride ? (flags.isBasicSave ?? true) : (originItem.system?.defense?.save?.basic ?? true);

    const targetsData = {};
    targetsData[tokenDoc.id] = {
        id: tokenDoc.id,
        name: tokenDoc.name,
        img: tokenDoc.texture?.src || tokenDoc.document?.texture?.src || "icons/svg/mystery-man.svg",
        isParty: isFriendlyOrOwnedToken(tokenDoc),
        hasRolled: false, 
        rollTotal: null, 
        degreeOfSuccess: null,
        isHealing: false, 
        isImmune: false, 
        hasApplied: false
    };

    const hazardName = originItem.name + " (Reaction)";
    const resolvedHazardDamage = customHazardDamage || flags.hazardDamage || null;

    const htmlContent = await renderAoEChatCard({
        targets: targetsData,
        itemName: hazardName,
        saveType: saveType,
        saveDC: saveDC,
        noSave: false,
        templateId: null,
        damageTotal: null
    }, game.user.isGM);

    await ChatMessage.create({
        speaker: ChatMessage.getSpeaker(), 
        content: htmlContent,
        flags: {
            [MODULE_ID]: {
                itemUuid: originItem.uuid, 
                variantId: resolvedVariantId,
                itemName: hazardName,
                saveType: saveType, 
                saveDC: saveDC, 
                isBasicSave: isBasicSave,
                targets: targetsData, 
                hazardDamage: resolvedHazardDamage,
                isReactive: true, 
                castLevel: resolveCastRank(originItem)
            }
        }
    });
}

const AER_ALLOWED_RULE_KEYS = new Set([
    "FlatModifier", "Note", "RollOption", "GrantItem",
    "Resistance", "Weakness", "Immunity", "DamageDice",
    "AdjustDegreeOfSuccess", "BaseSpeed", "Sense", "TokenEffectIcon"
]);

function getRegionOriginPoint(doc, originItem = null) {
    if (doc?.documentName === "Region") {
        const s = doc.shapes?.[0];
        if (s && Number.isFinite(s.x) && Number.isFinite(s.y)) {
            if (s.type === "rectangle" && Number.isFinite(s.width) && Number.isFinite(s.height)) {
                return { x: s.x + s.width / 2, y: s.y + s.height / 2 };
            }
            return { x: s.x, y: s.y };
        }
        const regionObj = doc.object || canvas.regions?.get(doc.id);
        if (regionObj?.center && Number.isFinite(regionObj.center.x) && Number.isFinite(regionObj.center.y)) {
            return { x: regionObj.center.x, y: regionObj.center.y };
        }
    }
    const casterToken = originItem?.actor?.getActiveTokens?.()?.[0];
    if (casterToken?.center) {
        return { x: casterToken.center.x, y: casterToken.center.y };
    }
    return null;
}

function buildCustomEffectItemData(customEffect, originItem, regionDoc = null, linkToRegion = false) {
    const validRules = Array.isArray(customEffect.rules)
        ? customEffect.rules.filter(r => r && typeof r === "object" && AER_ALLOWED_RULE_KEYS.has(r.key))
        : [];

    const durObj = customEffect.duration || {};
    const rawVal = durObj.value !== undefined && durObj.value !== null && durObj.value !== "" ? Number(durObj.value) : 1;
    const validUnits = ["rounds", "minutes", "hours", "days", "unlimited"];
    const unit = validUnits.includes(durObj.unit) ? durObj.unit : "rounds";
    const expiry = durObj.expiry === "turn-start" ? "turn-start" : "turn-end";

    const itemData = {
        name: customEffect.name || `Effect: ${originItem?.name || "AoE"}`,
        type: "effect",
        img: customEffect.img || originItem?.img || `systems/${game.system.id}/icons/default-icons/effect.svg`,
        system: {
            level: { value: originItem?.system?.level?.value || 1 },
            description: { value: customEffect.description ? `<p>${customEffect.description}</p>` : "" },
            duration: {
                value: unit === "unlimited" ? -1 : (isNaN(rawVal) ? 1 : rawVal),
                unit: unit,
                expiry: expiry,
                sustained: false
            },
            rules: foundry.utils.deepClone(validRules)
        }
    };

    if (regionDoc && linkToRegion) {
        itemData.flags = { [MODULE_ID]: { originRegion: regionDoc.id } };
    }
    return itemData;
}

async function applyForcedMovement(tokenPlaceable, originPoint, direction, distanceFt) {
    const reqFeet = Math.max(0, Number(distanceFt) || 0);
    const dir = direction === "pull" ? "pull" : "push";
    if (reqFeet <= 0) return { moved: false, reason: "zero", requestedFeet: 0, movedFeet: 0, direction: dir };

    if (!game.settings.get(MODULE_ID, "allowTokenMovement")) {
        return { moved: false, reason: "disabled", requestedFeet: reqFeet, movedFeet: 0, direction: dir };
    }
    if (!originPoint || !Number.isFinite(originPoint.x) || !Number.isFinite(originPoint.y)) {
        return { moved: false, reason: "noOrigin", requestedFeet: reqFeet, movedFeet: 0, direction: dir };
    }

    const tokenDoc = tokenPlaceable.document || tokenPlaceable;
    const tokenObj = tokenPlaceable.center ? tokenPlaceable : canvas.tokens?.get(tokenDoc.id);
    if (!tokenObj || !tokenDoc) return { moved: false, reason: "noToken", requestedFeet: reqFeet, movedFeet: 0, direction: dir };

    const gridSize = canvas.dimensions?.size || 100;
    const gridDist = canvas.scene?.grid?.distance || 5;
    const totalSteps = Math.floor(reqFeet / gridDist);
    if (totalSteps <= 0) return { moved: false, reason: "zero", requestedFeet: reqFeet, movedFeet: 0, direction: dir };

    const startX = tokenDoc.x;
    const startY = tokenDoc.y;
    const wPx = (tokenDoc.width || 1) * gridSize;
    const hPx = (tokenDoc.height || 1) * gridSize;
    const halfW = wPx / 2;
    const halfH = hPx / 2;
    const startCx = startX + halfW;
    const startCy = startY + halfH;

    let dx = startCx - originPoint.x;
    let dy = startCy - originPoint.y;
    if (dir === "pull") { dx = -dx; dy = -dy; }

    const distToOrigin = Math.hypot(dx, dy);
    if (distToOrigin < 1) {
        return { moved: false, reason: "atOrigin", requestedFeet: reqFeet, movedFeet: 0, direction: dir };
    }

    const ux = dx / distToOrigin;
    const uy = dy / distToOrigin;

    const myElev = tokenDoc.elevation ?? 0;
    const myLevel = tokenDoc.level || null;
    const blockingTokens = canvas.tokens.placeables.filter(other => {
        if (other.id === tokenDoc.id) return false;
        if (other.document.hidden) return false;
        if (["loot", "party"].includes(other.actor?.type)) return false;
        if (other.actor?.isDead || (other.actor?.system?.attributes?.hp?.value ?? 1) <= 0) return false;
        if (myLevel && other.document.level && other.document.level !== myLevel) return false;
        if (Math.abs((other.document.elevation ?? 0) - myElev) >= 5) return false;
        return true;
    });

    let curX = startX;
    let curY = startY;
    let movedSteps = 0;
    let stoppedBy = null;

    for (let s = 1; s <= totalSteps; s++) {
        const desiredX = startX + ux * gridSize * s;
        const desiredY = startY + uy * gridSize * s;
        const nextX = Math.round(desiredX / gridSize) * gridSize;
        const nextY = Math.round(desiredY / gridSize) * gridSize;

        if (nextX === curX && nextY === curY) continue;

        const curCx = curX + halfW;
        const curCy = curY + halfH;
        const nextCx = nextX + halfW;
        const nextCy = nextY + halfH;

        // Prevent pulling past the blast origin
        if (dir === "pull") {
            const dot = (nextCx - originPoint.x) * (startCx - originPoint.x) + (nextCy - originPoint.y) * (startCy - originPoint.y);
            if (dot < 0) {
                stoppedBy = "origin";
                break;
            }
        }

        // Wall collision check
        if (CONFIG.Canvas?.polygonBackends?.move?.testCollision) {
            try {
                const blockedByWall = CONFIG.Canvas.polygonBackends.move.testCollision(
                    { x: curCx, y: curCy },
                    { x: nextCx, y: nextCy },
                    { type: "move", mode: "any" }
                );
                if (blockedByWall) {
                    stoppedBy = "wall";
                    break;
                }
            } catch (e) {}
        }

        // Token footprint overlap check (2px inset avoids edge-touching false positives)
        const inset = 2;
        const blockedByToken = blockingTokens.some(other => {
            const ox = other.document.x;
            const oy = other.document.y;
            const ow = (other.document.width || 1) * gridSize;
            const oh = (other.document.height || 1) * gridSize;
            return (nextX + inset < ox + ow - inset) &&
                   (nextX + wPx - inset > ox + inset) &&
                   (nextY + inset < oy + oh - inset) &&
                   (nextY + hPx - inset > oy + inset);
        });
        if (blockedByToken) {
            stoppedBy = "token";
            break;
        }

        curX = nextX;
        curY = nextY;
        movedSteps++;
    }

    if (movedSteps > 0) {
        await tokenDoc.update({ x: curX, y: curY });
    }

    return {
        moved: movedSteps > 0,
        preX: startX,
        preY: startY,
        postX: curX,
        postY: curY,
        movedFeet: movedSteps * gridDist,
        requestedFeet: reqFeet,
        direction: dir,
        stoppedBy
    };
}

// --- CORE RULES ENGINE EXECUTOR ---
async function executeEffectRules(targetsArray, contextStr, outcomeStr, originItem, messageActor, regionDoc = null, contextData = {}) {
    if (!originItem) return;
    const resolvedVariantId = contextData.variantId || regionDoc?.getFlag(MODULE_ID, "variantId") || null;
    const flags = getEffectiveAoEFlags(originItem, resolvedVariantId);
    const rules = Array.isArray(flags.rules) ? flags.rules : Object.values(flags.rules || {});
    if (rules.length === 0) return;

    for (let rule of rules) {
        let isMatch = (rule.context === contextStr);

        if ((contextStr === "tokenEnter" || contextStr === "tokenMove") && 
            (rule.context === "tokenEnter" || rule.context === "tokenMove")) {
            isMatch = true;
        }

        if (!isMatch) continue;

        const isRegionEvent = ["tokenEnter", "tokenExit", "tokenMove", "turnStart", "turnEnd"].includes(contextStr);
        if (!isRegionEvent) {
            if (rule.outcome !== "always" && rule.outcome !== outcomeStr) {
                let isComboMatch = false;
                if (rule.outcome === "failOrWorse" && (outcomeStr === "failure" || outcomeStr === "criticalFailure")) isComboMatch = true;
                if (rule.outcome === "successOrBetter" && (outcomeStr === "success" || outcomeStr === "criticalSuccess")) isComboMatch = true;
                if (rule.outcome === "successOrWorse" && ["success", "failure", "criticalFailure"].includes(outcomeStr)) isComboMatch = true;

                if (!isComboMatch) continue;
            }
        }
        
        let validTargets = targetsArray;

        if (rule.alliance && rule.alliance !== "all") {
            const casterAlliance = messageActor?.alliance || originItem?.actor?.alliance || "party";
            validTargets = validTargets.filter(t => {
                const targetAlliance = t.actor?.alliance;
                if (!targetAlliance) return true;
                if (rule.alliance === "enemy") return targetAlliance !== casterAlliance;
                if (rule.alliance === "ally") return targetAlliance === casterAlliance;
                return true;
            });
        }

        if (rule.trait && rule.trait.trim() !== "") {
            const reqTraits = rule.trait.split(",").map(t => t.trim().toLowerCase()).filter(t => t !== "");
            validTargets = validTargets.filter(t => {
                const actorTraits = t.actor?.system?.traits?.value || [];
                return actorTraits.some(tr => reqTraits.includes(tr.toLowerCase()));
            });
        }

        if (validTargets.length === 0) continue;

        if (rule.promptSave) {
            let ruleDamage = null;
            if (rule.damageFormula && rule.damageFormula.trim() !== "") {
                const rollData = originItem ? originItem.getRollData() : {};
                const parsedFormula = Roll.replaceFormulaData(rule.damageFormula.trim(), rollData);
                ruleDamage = rule.damageType ? `(${parsedFormula})[${rule.damageType}]` : parsedFormula;
            }
            for (let t of validTargets) {
                const doc = t.document || t;
                await generateReactiveSaveCard(doc, originItem, regionDoc, ruleDamage, resolvedVariantId);
            }
            continue;
        }

        if (rule.conditionUuid) {
            let cleanUuid = rule.conditionUuid.trim();
            const match = cleanUuid.match(/@UUID\[(.*?)\]/);
            if (match) cleanUuid = match[1];
            if (cleanUuid.includes("{")) cleanUuid = cleanUuid.split("{")[0];

            try {
                let conditionItem;
                const cm = getSystemConditionManager();
                if (!cleanUuid.includes(".")) {
                    conditionItem = cm?.getCondition(cleanUuid.toLowerCase());
                } else {
                    conditionItem = await fromUuid(cleanUuid);
                }

                if (conditionItem) {
                    let itemData;
                    const valueInt = parseInt(rule.conditionValue);
                    const durationInt = parseInt(rule.conditionDuration);
                    const hasDuration = !isNaN(durationInt) && durationInt > 0;

                    if (hasDuration) {
                        const cUuid = conditionItem.sourceId || conditionItem.flags?.core?.sourceId || conditionItem.uuid;

                        let grantRule = {
                            key: "GrantItem",
                            uuid: cUuid,
                            allowDuplicate: false,
                            replaceSelf: false
                        };

                        if (!isNaN(valueInt) && conditionItem.system?.value?.isValued) {
                            grantRule.alterations = [{ property: "badge-value", mode: "upgrade", value: valueInt }];
                        }
                        itemData = {
                            name: `Effect: ${originItem?.name || "Hazard"} (${conditionItem.name})`,
                            type: "effect",
                            img: conditionItem.img || "systems/pf2e/icons/default-icons/effect.svg",
                            system: {
                                level: { value: originItem?.system?.level?.value || 1 },
                                duration: { value: durationInt, unit: "rounds", expiry: "turn-end", sustained: false },
                                rules: [grantRule]
                            }
                        };
                    } else {
                        itemData = conditionItem.toObject();
                        delete itemData._id;

                        if (!isNaN(valueInt)) {
                            itemData.system.value = itemData.system.value || {};
                            itemData.system.value.value = valueInt;
                        }
                    }

                    const linkToRegion = !!(regionDoc && (rule.removeOnExit || regionDoc.getFlag(MODULE_ID, "isSustained")));
                    if (linkToRegion) {
                        itemData.flags = itemData.flags || {};
                        itemData.flags[MODULE_ID] = itemData.flags[MODULE_ID] || {};
                        itemData.flags[MODULE_ID].originRegion = regionDoc.id;
                    }

                    for (let t of validTargets) {
                        const actor = t.actor || t.document?.actor;
                        const tokenId = t.id || t.document?.id;
                        const tokenName = t.name || t.document?.name || "Target";
                        
                        if (!actor) continue;

                        const createdItems = await actor.createEmbeddedDocuments("Item", [itemData]);

                        if (linkToRegion) {
                            for (let c of createdItems) {
                                try { await c.setFlag(MODULE_ID, "originRegion", regionDoc.id); } catch(err) {}
                            }
                        }

                        const effectBadge = !isNaN(valueInt) ? ` ${valueInt}` : "";
                        const effectRounds = hasDuration ? ` (${durationInt} Rnds)` : "";
                        
                        const effectMsg = `<span style="font-weight: bold; color: var(--aer-accent-purple);">+ ${conditionItem.name}${effectBadge}${effectRounds}</span>`;
                        const visualChip = `<span class="aer-chip-condition">+ ${conditionItem.name}${effectBadge}</span>`;

                        if (window.aoeEasyResolveApplying?.receipt) {
                            let existingEntry = window.aoeEasyResolveApplying.receipt.find(r => r.tokenId === tokenId);
                            if (existingEntry) {
                                existingEntry.saveNote = existingEntry.saveNote ? `${existingEntry.saveNote}<br>${effectMsg}` : effectMsg;
                                existingEntry.appliedConditions = existingEntry.appliedConditions || [];
                                existingEntry.appliedConditions.push(visualChip);
                            } else {
                                window.aoeEasyResolveApplying.receipt.push({
                                    tokenId: tokenId, speaker: { alias: tokenName }, img: t.document?.texture?.src || "icons/svg/mystery-man.svg",
                                    content: `<span style="font-weight: bold; color: #888;">Effect Applied</span>`, 
                                    saveNote: effectMsg,
                                    forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false },
                                    appliedConditions: [visualChip]
                                });
                            }
                        } else {
                            console.log(`AoE Easy Resolve | Applied ${conditionItem.name} to ${tokenName}.`);
                        }
                    }
                } else {
                    console.warn(`AoE Easy Resolve | Could not locate condition: ${cleanUuid}`);
                }
            } catch(e) { 
                console.error("AoE Easy Resolve | Error applying condition", e); 
            }
        }

        if (rule.customEffect && rule.customEffect.name) {
            try {
                const linkToRegion = !!(regionDoc && (rule.removeOnExit || regionDoc.getFlag(MODULE_ID, "isSustained")));
                const effectData = buildCustomEffectItemData(rule.customEffect, originItem, regionDoc, linkToRegion);

                for (let t of validTargets) {
                    const actor = t.actor || t.document?.actor;
                    const tokenId = t.id || t.document?.id;
                    const tokenName = t.name || t.document?.name || "Target";
                    if (!actor) continue;

                    const createdItems = await actor.createEmbeddedDocuments("Item", [effectData]);
                    if (linkToRegion) {
                        for (let c of createdItems) {
                            try { await c.setFlag(MODULE_ID, "originRegion", regionDoc.id); } catch (err) {}
                        }
                    }

                    const effectMsg = `<span style="font-weight: bold; color: var(--aer-accent-purple);">+ ${effectData.name}</span>`;
                    const visualChip = `<span class="aer-chip-condition">+ ${effectData.name}</span>`;

                    if (window.aoeEasyResolveApplying?.receipt) {
                        let existingEntry = window.aoeEasyResolveApplying.receipt.find(r => r.tokenId === tokenId);
                        if (existingEntry) {
                            existingEntry.saveNote = existingEntry.saveNote ? `${existingEntry.saveNote}<br>${effectMsg}` : effectMsg;
                            existingEntry.appliedConditions = existingEntry.appliedConditions || [];
                            existingEntry.appliedConditions.push(visualChip);
                        } else {
                            window.aoeEasyResolveApplying.receipt.push({
                                tokenId, speaker: { alias: tokenName }, img: t.document?.texture?.src || "icons/svg/mystery-man.svg",
                                content: `<span style="font-weight: bold; color: #888;">Effect Applied</span>`,
                                saveNote: effectMsg,
                                forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false },
                                appliedConditions: [visualChip]
                            });
                        }
                    }
                }
            } catch (e) {
                console.error("AoE Easy Resolve | Error applying customEffect", e);
            }
        }

        if (rule.damageFormula) {
            try {
                const rollData = originItem ? originItem.getRollData() : {};
                const parsedFormula = Roll.replaceFormulaData(rule.damageFormula, rollData);

                if (rule.isPersistent) {
                    const cm = getSystemConditionManager();
                    const baseCond = cm?.getCondition("persistent-damage")?.toObject();
                    if (baseCond) {
                        const dmgType = rule.damageType || "untyped";
                        const dcVal = parseInt(rule.persistentDC) || 15;
                        baseCond.system.persistent = { formula: parsedFormula, damageType: dmgType, dc: dcVal };

                        const linkToRegion = !!(regionDoc && (rule.removeOnExit || regionDoc.getFlag(MODULE_ID, "isSustained")));
                        if (linkToRegion) {
                            baseCond.flags = baseCond.flags || {};
                            baseCond.flags[MODULE_ID] = { originRegion: regionDoc.id };
                        }

                        for (let t of validTargets) {
                            const actor = t.actor || t.document?.actor;
                            const tokenId = t.id || t.document?.id;
                            const tokenName = t.name || t.document?.name || "Target";
                            if (!actor) continue;

                            const createdItems = await actor.createEmbeddedDocuments("Item", [baseCond]);
                            if (linkToRegion) {
                                for (let c of createdItems) {
                                    try { await c.setFlag(MODULE_ID, "originRegion", regionDoc.id); } catch (err) {}
                                }
                            }

                            const pNote = `<span style="color:#ff6b6b">Persistent:</span> ${parsedFormula} ${dmgType}`;
                            const pChip = `<span class="aer-chip-condition aer-chip-persist">Persistent: ${parsedFormula} ${dmgType}</span>`;

                            if (window.aoeEasyResolveApplying?.receipt) {
                                let existingEntry = window.aoeEasyResolveApplying.receipt.find(r => r.tokenId === tokenId);
                                if (existingEntry) {
                                    existingEntry.saveNote = existingEntry.saveNote ? `${existingEntry.saveNote}<br>${pNote}` : pNote;
                                    existingEntry.appliedConditions = existingEntry.appliedConditions || [];
                                    existingEntry.appliedConditions.push(pChip);
                                    if (existingEntry.audit) {
                                        existingEntry.audit.appliedPersistent = existingEntry.audit.appliedPersistent || [];
                                        existingEntry.audit.appliedPersistent.push({ formula: parsedFormula, type: dmgType });
                                    }
                                } else {
                                    window.aoeEasyResolveApplying.receipt.push({
                                        tokenId, speaker: { alias: tokenName }, img: t.document?.texture?.src || "icons/svg/mystery-man.svg",
                                        content: `<span style="font-weight: bold; color: #ff6b6b;">Persistent Damage</span>`,
                                        saveNote: pNote,
                                        forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false },
                                        appliedConditions: [pChip]
                                    });
                                }
                            }
                        }
                    }
                } else {
                    const formula = rule.damageType ? `(${parsedFormula})[${rule.damageType}]` : parsedFormula;
                    const pf2eDamageClass = CONFIG.Dice.rolls.find(r => r.name === "DamageRoll") || Roll;
                    const dRoll = await new pf2eDamageClass(formula, rollData).evaluate();

                    const outcomeLabels = { criticalSuccess: "Critical", success: "Hit/Success", failure: "Miss/Failure", criticalFailure: "Critical Miss", always: "Persistent" };
                    const traitNotice = rule.trait ? ` (vs ${rule.trait})` : "";
                    const speakerActor = messageActor || game.user.character;
                    const speakerParams = speakerActor ? { actor: speakerActor } : {};

                    await dRoll.toMessage({
                        speaker: ChatMessage.getSpeaker(speakerParams),
                        flavor: `<strong>${outcomeLabels[outcomeStr] || "Effect"} Damage!${traitNotice}</strong><br><span style="font-size: 0.9em; color: #555;">Triggered by: ${originItem.name}</span>`
                    });
                }
            } catch(e) { 
                console.error("AoE Easy Resolve | Error applying rule damage", e); 
            }
        }

        if (rule.forcedMovement && Number(rule.forcedMovement.distance) > 0) {
            const originPoint = contextData.originPoint || getRegionOriginPoint(regionDoc, originItem);
            const dir = rule.forcedMovement.direction === "pull" ? "pull" : "push";
            const dist = Number(rule.forcedMovement.distance);
            const verb = dir === "pull" ? "Pulled" : "Pushed";
            const reqVerb = dir === "pull" ? "Pull" : "Push";

            for (let t of validTargets) {
                const tokenId = t.id || t.document?.id;
                const tokenName = t.name || t.document?.name || "Target";
                const moveRes = await applyForcedMovement(t, originPoint, dir, dist);

                let chipText = `${reqVerb} ${dist} ft (Manual)`;
                if (moveRes.moved) {
                    const stopTag = moveRes.stoppedBy ? ` (${moveRes.stoppedBy})` : "";
                    chipText = `${verb} ${moveRes.movedFeet} ft${stopTag}`;
                } else if (moveRes.reason !== "disabled") {
                    const stopTag = moveRes.stoppedBy ? ` (${moveRes.stoppedBy})` : "";
                    chipText = `${reqVerb} Blocked${stopTag}`;
                }

                const moveChip = `<span class="aer-chip-condition aer-chip-move"><i class="fas fa-arrows-alt"></i> ${chipText}</span>`;
                if (window.aoeEasyResolveApplying?.receipt) {
                    let existingEntry = window.aoeEasyResolveApplying.receipt.find(r => r.tokenId === tokenId);
                    if (existingEntry) {
                        existingEntry.appliedConditions = existingEntry.appliedConditions || [];
                        existingEntry.appliedConditions.push(moveChip);
                        if (moveRes.moved && !existingEntry.movementUndo) {
                            existingEntry.movementUndo = { preX: moveRes.preX, preY: moveRes.preY };
                        }
                    } else {
                        window.aoeEasyResolveApplying.receipt.push({
                            tokenId, speaker: { alias: tokenName }, img: t.document?.texture?.src || "icons/svg/mystery-man.svg",
                            content: `<span style="font-weight: bold; color: #7cc7ff;">${chipText}</span>`,
                            saveNote: chipText,
                            movementUndo: moveRes.moved ? { preX: moveRes.preX, preY: moveRes.preY } : null,
                            forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false },
                            appliedConditions: [moveChip]
                        });
                    }
                }
            }
        }

        if (rule.note && String(rule.note).trim()) {
            const esc = foundry.utils.escapeHTML ?? (t => String(t));
            const cleanNote = esc(String(rule.note).trim());
            const noteMsg = `<span style="font-weight: bold; color: #f7dc6f;">Note:</span> ${cleanNote}`;
            const noteChip = `<span class="aer-chip-condition aer-chip-note"><i class="fas fa-sticky-note"></i> ${cleanNote}</span>`;

            for (let t of validTargets) {
                const tokenId = t.id || t.document?.id;
                const tokenName = t.name || t.document?.name || "Target";

                if (window.aoeEasyResolveApplying?.receipt) {
                    let existingEntry = window.aoeEasyResolveApplying.receipt.find(r => r.tokenId === tokenId);
                    if (existingEntry) {
                        existingEntry.saveNote = existingEntry.saveNote ? `${existingEntry.saveNote}<br>${noteMsg}` : noteMsg;
                        existingEntry.appliedConditions = existingEntry.appliedConditions || [];
                        existingEntry.appliedConditions.push(noteChip);
                    } else {
                        window.aoeEasyResolveApplying.receipt.push({
                            tokenId, speaker: { alias: tokenName }, img: t.document?.texture?.src || "icons/svg/mystery-man.svg",
                            content: `<span style="font-weight: bold; color: #f7dc6f;">Note</span>`,
                            saveNote: noteMsg,
                            forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false },
                            appliedConditions: [noteChip]
                        });
                    }
                } else {
                    const gmIds = game.users.filter(u => u.isGM).map(u => u.id);
                    await ChatMessage.create({
                        speaker: ChatMessage.getSpeaker(),
                        whisper: gmIds,
                        content: `<div class="aoe-easy-resolve-card"><div class="aer-gm-note-banner"><i class="fas fa-sticky-note"></i> <span><strong>${esc(originItem.name)} (${esc(tokenName)}):</strong> ${cleanNote}</span></div></div>`
                    });
                }
            }
        }
    }
}

Hooks.once("init", async function () {
    console.log(`${MODULE_ID} | Initializing module`);

    // --- HEAVY DIAGNOSTIC SOCKET LISTENER ---
    game.socket.on(`module.${MODULE_ID}`, (data) => {
        console.log(`AoE Easy Resolve | 📡 SOCKET RECEIVED: ${data.action}`, data);

        if (!game.user.isGM) {
            console.log(`AoE Easy Resolve | 🛑 Socket Rejected: I am not a GM.`);
            return;
        }

        const designatedGMId = game.users.activeGM?.id || game.users.find(u => u.isGM && u.active)?.id;
        if (designatedGMId && game.user.id !== designatedGMId) {
            console.log(`AoE Easy Resolve | 🛑 Socket Rejected: I am a GM, but not the primary Active GM.`);
            return;
        }

        console.log(`AoE Easy Resolve | ✅ Socket Accepted! Routing to queue...`);
        handleSocketPayload(data);
    });

    

    game.settings.register(MODULE_ID, "disableAutomation", {
        name: "AOE.Config.DisableAutomationName",
        hint: "AOE.Config.DisableAutomationHint",
        scope: "world",
        config: true,
        type: Boolean,
        default: false
    });

    game.settings.register(MODULE_ID, "defaultToWizard", {
        name: "AOE.Config.DefaultToWizardName",
        hint: "AOE.Config.DefaultToWizardHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, "blockAoEWithWalls", {
        name: "Block AoEs with Walls (Line of Effect)",
        hint: "Prevents radial AoE shapes (Bursts, Cones, Lines, Emanations) from targeting tokens behind solid walls.",
        scope: "world",
        config: true,
        type: Boolean,
        default: true
    });

    game.settings.register(MODULE_ID, "gmReviewMode", {
        name: "GM Review Mode (Whisper Cards First)",
        hint: "New AoE resolution cards are whispered only to the GM so you can prune or adjust targets before broadcasting the card to players.",
        scope: "world",
        config: true,
        type: Boolean,
        default: false
    });

    game.settings.register(MODULE_ID, "playerBreakdownMode", {
        name: "Resolution Summary Info Visibility (Players)",
        hint: "Controls what non-GM players see when hovering or clicking the info icon on Resolution Summary cards.",
        scope: "world",
        config: true,
        type: String,
        choices: {
            pf2e: "Mirror PF2e Metagame Breakdown Setting",
            public: "Public Info Only on Enemies (Full on Owned Tokens)",
            hideEnemies: "Hide Info Icon on Enemies (Owned Tokens Only)",
            gmOnly: "GM Only (Hide All Info Icons for Players)",
            showAll: "Show Full Breakdown & Math Audit to Everyone"
        },
        default: "pf2e"
    });

    game.settings.register(MODULE_ID, "maskEnemyDamageText", {
        name: "Mask Enemy Damage Numbers for Players",
        hint: "Replaces exact damage totals on non-owned enemy summary rows (e.g., '9 damage' -> 'Damaged') so players cannot back-calculate weaknesses.",
        scope: "world",
        config: true,
        type: String,
        choices: {
            never: "Never (Show Exact Numbers)",
            pf2e: "Mirror PF2e Metagame Show Results Setting",
            always: "Always Mask Enemy Rows for Players"
        },
        default: "never"
    });

    game.settings.register(MODULE_ID, "hideEnemyNames", {
        name: "Hide Enemy Names on Cards (Players)",
        hint: "Obfuscates non-party enemy names as 'Unknown Creature' on AoE save cards and Resolution Summaries for players (hovering still highlights the token on the canvas).",
        scope: "world",
        config: true,
        type: String,
        choices: {
            never: "Never (Always Show Token Names)",
            token: "Respect Token Name Visibility (Hide unless Hover/Always)",
            always: "Always Hide Enemy Names ('Unknown Creature')"
        },
        default: "never"
    });

    game.settings.register(MODULE_ID, "hideEnemySaveRolls", {
        name: "Hide Enemy Save Totals & Modifiers (Players)",
        hint: "Hides enemy saving throw totals and/or modifier breakdown tooltips on AoE save cards for players, leaving only the degree of success.",
        scope: "world",
        config: true,
        type: String,
        choices: {
            never: "Never (Show Roll Totals & Modifier Breakdowns)",
            pf2e: "Mirror System Breakdown Setting (Hide Breakdown Only)",
            hideBreakdown: "Hide Modifier Breakdown Tooltip Only (Keep Total)",
            hideAll: "Hide Roll Total & Breakdown (Show Save Result Only)"
        },
        default: "never"
    });

    game.settings.register(MODULE_ID, "allowPlayerAgentConfig", {
        name: "Allow Players to Use External AoE Configuration API",
        hint: "When disabled (default), only GMs can apply AoE Easy Resolve configurations through the module's public Agent API. When enabled, players may configure items on actors they own.",
        scope: "world",
        config: true,
        type: Boolean,
        default: false
    });
    game.settings.register(MODULE_ID, "allowTokenMovement", {
        name: "Allow Forced Token Movement (Push / Pull)?",
        hint: "When enabled, AoE rules with Push or Pull effects automatically slide tokens along the blast vector, stopping cleanly at walls and other tokens (and reversible via Undo). Disabled by default.",
        scope: "world",
        config: true,
        type: Boolean,
        default: false
    });

    game.settings.register(MODULE_ID, "enableExperimentalPresets", {
        name: "Enable Curated Spell & Item Presets (Experimental)",
        hint: "Applies curated AoE Easy Resolve rules to ~1,475 PF2e & SF2e spells and items when no custom item config or companion module (like Necromancer Thrall Helper) is present. Priority: User Config > Companion Modules > Presets.",
        scope: "world",
        config: true,
        type: Boolean,
        default: false,
        onChange: () => { loadExperimentalPresets(); }
    });

    game.settings.register(MODULE_ID, "presetsAnnouncementSeen", {
        name: "Experimental Presets Announcement Seen",
        scope: "world",
        config: false,
        type: Boolean,
        default: false
    });

    loadTemplates([
        `modules/${MODULE_ID}/templates/chat-card.hbs`,
        `modules/${MODULE_ID}/templates/item-config.hbs`,
        `modules/${MODULE_ID}/templates/damage-audit.hbs`
    ]);
});

Hooks.once("ready", async () => {
    await loadExperimentalPresets();

    if (!game.user.isGM) return;
    if (game.settings.get(MODULE_ID, "presetsAnnouncementSeen")) return;

    const content = `
        <div style="display: flex; flex-direction: column; gap: 10px; line-height: 1.45;">
            <p style="margin: 0;">Hey! I've recently gone through and curated a huge list of spells, items, and effects that should now work properly out of the box using the AoE Easy Resolve formula.</p>
            <p style="margin: 0;">This feature is still <strong>experimental</strong>, so it is off by default, and can be toggled anytime in <strong>Configure Settings &rarr; AoE Easy Resolve</strong>.</p>
            <div style="background: rgba(155, 89, 182, 0.12); border: 1px solid rgba(155, 89, 182, 0.4); border-radius: 4px; padding: 8px 10px; font-size: 0.9em;">
                <strong>Priority Order (Rule of the Land):</strong>
                <ol style="margin: 4px 0 0 18px; padding: 0;">
                    <li><strong>Your Custom Configs</strong> always win (including "Ignore This Item").</li>
                    <li><strong>Companion Modules</strong> (like <em>Necromancer Thrall Helper</em>) take precedence for any spells they manage.</li>
                    <li><strong>Experimental Presets</strong> are only used when nothing above is configured for that item.</li>
                </ol>
            </div>
        </div>
    `;

    const markSeen = async () => {
        try { await game.settings.set(MODULE_ID, "presetsAnnouncementSeen", true); } catch (e) {}
    };

    const enableNow = async () => {
        await markSeen();
        await game.settings.set(MODULE_ID, "enableExperimentalPresets", true);
        ui.notifications.info("AoE Easy Resolve | Experimental Spell & Item Presets enabled!");
    };

    if (foundry.applications?.api?.DialogV2) {
        const choice = await foundry.applications.api.DialogV2.wait({
            window: { title: "AoE Easy Resolve: Experimental Presets", icon: "fas fa-gift" },
            position: { width: 460 },
            content,
            rejectClose: false,
            buttons: [
                { action: "enable", label: "Enable Now", icon: "fas fa-check", default: true },
                { action: "dismiss", label: "Keep Disabled", icon: "fas fa-times" }
            ]
        });
        if (choice === "enable") await enableNow();
        else await markSeen();
    } else {
        new Dialog({
            title: "AoE Easy Resolve: Experimental Presets",
            content,
            buttons: {
                enable: { icon: '<i class="fas fa-check"></i>', label: "Enable Now", callback: enableNow },
                dismiss: { icon: '<i class="fas fa-times"></i>', label: "Keep Disabled", callback: markSeen }
            },
            default: "enable",
            close: markSeen
        }, { width: 460 }).render(true);
    }
});

// --- APPLICATION V2 CONFIGURATOR ---
const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications?.api || {};

class AoEItemConfigApp extends HandlebarsApplicationMixin(ApplicationV2) {
    static instances = new Map();

    constructor(doc) {
        super({ id: `aoe-config-${doc.id}` });
        this.doc = doc;
        this.item = doc;
        AoEItemConfigApp.instances.set(doc.uuid, this);
    }

    get title() {
        return `AoE Config: ${this.doc?.name || "Effect"}`;
    }

    static DEFAULT_OPTIONS = {
        tag: "form",
        window: {
            title: "AoE Easy Resolve Configuration",
            icon: "fas fa-bullseye",
            resizable: true,
            controls: [
                { icon: "fas fa-magic", label: "Toggle Wizard Mode", action: "toggleWizard" }
            ]
        },
        position: { width: 650, height: 700 },
        form: { handler: function(e, f, d) { return this._onSubmit(e, f, d); }, submitOnChange: false, closeOnSubmit: true },
        actions: {
            addRule: function(e, t) { this._onAddRule(e, t); },
            deleteRule: function(e, t) { this._onDeleteRule(e, t); },
            deleteVariant: function(e, t) { this._onDeleteVariant(e, t); },
            toggleWizard: function(e, t) { this._onToggleWizard(e, t); },
            addDamagePart: function(e, t) { this._onAddDamagePart(e, t); },
            addWizardEffect: function(e, t) { this._onAddWizardEffect(e, t); },
            deleteWizardEffect: function(e, t) { this._onDeleteWizardEffect(e, t); },
            deleteDamagePart: function(e, t) { this._onDeleteDamagePart(e, t); }
        }
    };

    static PARTS = {
        form: { template: `modules/${MODULE_ID}/templates/item-config.hbs` }
    };

    static async show(item) {
        let app = this.instances.get(item.uuid);
        if (app) return app.render(true, { focus: true });
        app = new this(item);
        return app.render(true);
    }

    async _prepareContext(options) {
        const rawFlags = this.item.flags[MODULE_ID] || {};
        const flags = getBaseAoEFlags(this.item);

        const pf2eDamageTypes = CONFIG.PF2E?.damageTypes || {};
        const damageTypeOptions = Object.entries(pf2eDamageTypes).map(([key, name]) => {
            return { key: key, label: game.i18n.localize(name), selected: flags.customDamageType === key ? "selected" : "" };
        });
        damageTypeOptions.sort((a, b) => a.label.localeCompare(b.label));
        damageTypeOptions.unshift({ key: "", label: "None / Untyped", selected: !flags.customDamageType ? "selected" : "" });
        
        let rawDamageParts = Array.isArray(flags.damageParts) ? flags.damageParts : Object.values(flags.damageParts || {});
        if (rawDamageParts.length === 0) rawDamageParts = [{ dice: "", die: "d6", type: "" }];

        const mappedDamageParts = rawDamageParts.map((p, i) => ({
            index: i,
            dice: p.dice || "",
            dieOptions: ["d4", "d6", "d8", "d10", "d12"].map(d => ({ value: d, selected: p.die === d ? "selected" : "" })),
            typeOptions: damageTypeOptions.map(dto => ({ ...dto, selected: p.type === dto.key ? "selected" : "" }))
        }));

        const rawRules = Array.isArray(flags.rules) ? flags.rules : Object.values(flags.rules || {});
        
        const processedRules = rawRules
            .map((r, i) => {
                if (r.isWizardRule) return null;
                return {
                    index: i,
                    isAttack: r.context === "attack" || !r.context,
                    isSave: r.context === "save",
                    isReactiveSave: r.context === "reactiveSave",
                    isTokenEnter: r.context === "tokenEnter",
                    isTokenExit: r.context === "tokenExit",
                    isTokenMove: r.context === "tokenMove",
                    isTurnStart: r.context === "turnStart",
                    isTurnEnd: r.context === "turnEnd",
                    isAlways: r.outcome === "always",
                    isCS: r.outcome === "criticalSuccess",
                    isSuccessOrBetter: r.outcome === "successOrBetter",
                    isSuccessOrWorse: r.outcome === "successOrWorse",
                    isFailOrWorse: r.outcome === "failOrWorse",
                    isS: r.outcome === "success",
                    isF: r.outcome === "failure",
                    isCF: r.outcome === "criticalFailure",
                    promptSave: r.promptSave || false,
                    trait: r.trait || "",
                    conditionUuid: r.conditionUuid || "",
                    conditionValue: r.conditionValue ?? "",
                    conditionDuration: r.conditionDuration ?? "",
                    damageFormula: r.damageFormula || "",
                    damageTypeOptions: damageTypeOptions.map(dto => ({ ...dto, selected: r.damageType === dto.key ? "selected" : "" })),
                    isAllianceAll: !r.alliance || r.alliance === "all",
                    isAllianceEnemy: r.alliance === "enemy",
                    isAllianceAlly: r.alliance === "ally",
                    removeOnExit: r.removeOnExit || false,
                    isPersistent: !!r.isPersistent,
                    persistentDC: r.persistentDC ?? "",
                    moveNone: !r.forcedMovement?.direction,
                    movePush: r.forcedMovement?.direction === "push",
                    movePull: r.forcedMovement?.direction === "pull",
                    moveDistance: r.forcedMovement?.distance ?? "",
                    customEffectName: r.customEffect?.name || "",
                  customEffectJson: r.customEffect ? JSON.stringify(r.customEffect) : "",
                  note: r.note || ""
              };
            })
            .filter(r => r !== null);

            const commonConditions = ["Blinded", "Clumsy", "Dazzled", "Deafened", "Enfeebled", "Fascinated", "Fleeing", "Frightened", "Grabbed", "Immobilized", "Off-Guard", "Paralyzed", "Prone", "Restrained", "Sickened", "Slowed", "Stunned", "Suppressed"];
        
            let rawWizardEffects = Array.isArray(flags.wizardEffects) ? flags.wizardEffects : Object.values(flags.wizardEffects || {});
            if (rawWizardEffects.length === 0) rawWizardEffects = [{ slug: "frightened", value: 1, duration: "", outcome: "failure" }];
    
            const mappedWizardEffects = rawWizardEffects.map((e, i) => ({
                index: i,
                value: e.value || "",
                duration: e.duration || "",
                selCF: e.outcome === "criticalFailure" ? "selected" : "",
                selFailOrWorse: e.outcome === "failOrWorse" ? "selected" : "",
                selF: e.outcome === "failure" ? "selected" : "",
                selS: e.outcome === "success" ? "selected" : "",
                selSuccessOrWorse: e.outcome === "successOrWorse" ? "selected" : "",
                selSuccessOrBetter: e.outcome === "successOrBetter" ? "selected" : "",
            selCS: e.outcome === "criticalSuccess" ? "selected" : "",
            selAlways: e.outcome === "always" ? "selected" : "",
            conditionOptions: commonConditions.map(c => ({ key: c.toLowerCase(), label: c, selected: e.slug === c.toLowerCase() ? "selected" : "" }))
        }));

        return {
            isWizard: rawFlags.wizardMode ?? game.settings.get(MODULE_ID, "defaultToWizard"), 
            isBasicSave: flags.isBasicSave ?? true, 
            mappedWizardEffects: mappedWizardEffects,
            useWizardEffects: flags.useWizardEffects || false,
            mappedDamageParts: mappedDamageParts,
            ignoreAoE: flags.ignoreAoE || false,
            enableMultiTarget: flags.enableMultiTarget || false,
            isAreaDamage: flags.isAreaDamage || false,
            useOverride: flags.useOverride || false,
            provideTemplate: flags.provideTemplate || false,
            isCone: flags.templateType === "cone" || !flags.templateType,
            isCircle: flags.templateType === "circle",
            isRay: flags.templateType === "ray",
            isEmanation: flags.templateType === "emanation",
            isRect: flags.templateType === "rect",
            templateDistance: flags.templateDistance || 15,
            excludeCaster: flags.excludeCaster || false,
            zoneHeight: flags.zoneHeight ?? "",
            hazardDuration: flags.hazardDuration || "",
            terrainEffect: flags.terrainEffect || "none",
            terrainNone: !flags.terrainEffect || flags.terrainEffect === "none",
            terrainDifficult: flags.terrainEffect === "difficult",
            terrainGreater: flags.terrainEffect === "greater",
            isFort: flags.saveType === "fortitude",
            isReflex: flags.saveType === "reflex" || !flags.saveType,
            isWill: flags.saveType === "will",
            saveDC: flags.saveDC || "",
            dcType: flags.dcType || "custom",
            isCustomDC: !flags.dcType || flags.dcType === "custom",
            isClassDC: flags.dcType === "class",
            isSpellDC: flags.dcType === "spell",
            isHighestDC: flags.dcType === "highest",
            useCustomDamage: flags.useCustomDamage || false,
            baseDamage: flags.baseDamage || flags.customDamage || "", 
            scaleDamage: flags.scaleDamage || "",
            scaleMode: flags.scaleMode || "none",
            scaleNone: !flags.scaleMode || flags.scaleMode === "none",
            scaleSpellRank: flags.scaleMode === "spellRank",
            scaleActorLevel: flags.scaleMode === "actorLevel",
            scaleCantrip: flags.scaleMode === "cantrip",
            customDamage: flags.customDamage || "",
            tacticalDrawing: flags.tacticalDrawing || false,
            tacticalBlocks: flags.tacticalBlocks || "",
            useCustomColor: flags.useCustomColor || false,
            customColor: flags.customColor || game.user?.color?.css || "#ff5500",
            damageTypeOptions: damageTypeOptions,
            multipliers: flags.multipliers || { criticalSuccess: "0", success: "0.5", failure: "1", criticalFailure: "2" },
            persistentMultipliers: flags.persistentMultipliers || { criticalSuccess: "0", success: "0", failure: "1", criticalFailure: "2" },
            isSustained: !!flags.isSustained,
            sustainRetrigger: !!flags.sustainRetrigger,
            gmNote: flags.gmNote || "",
            variants: Array.isArray(flags.variants) ? flags.variants : Object.values(flags.variants || {}),
            processedRules: processedRules,
            enemyBaseStandard: !flags.enemyBaseEffect || flags.enemyBaseEffect === 'standard',
            enemyBaseHeal: flags.enemyBaseEffect === 'heal',
            enemyBaseImmune: flags.enemyBaseEffect === 'immune',
            allyBaseStandard: !flags.allyBaseEffect || flags.allyBaseEffect === 'standard',
            allyBaseHeal: flags.allyBaseEffect === 'heal',
            allyBaseImmune: flags.allyBaseEffect === 'immune'
        };
    }

    _onRender(context, options) {
        super._onRender(context, options);
        const html = this.element;
        
        // --- ADVANCED TAB ROUTER ---
        html.querySelectorAll(".aer-app-nav a.item").forEach(t => {
            t.addEventListener("click", (ev) => {
                const tabName = ev.currentTarget.dataset.tab;
                html.querySelectorAll(".aer-app-nav a.item").forEach(i => i.classList.remove("active"));
                html.querySelectorAll(".aer-tab-content .tab").forEach(c => c.classList.remove("active"));
                ev.currentTarget.classList.add("active");
                html.querySelector(`.aer-tab-content .tab[data-tab='${tabName}']`).classList.add("active");
            });
        });
        html.querySelector(".aer-app-nav a.item")?.click();

        // --- WIZARD LOGIC ---
        if (context.isWizard) {
            this._wizardStep = this._wizardStep || 1;
            const totalSteps = 6;

            const updateWizardUI = () => {
                html.querySelectorAll(".wizard-step").forEach(el => {
                    el.style.display = parseInt(el.dataset.step) === this._wizardStep ? "block" : "none";
                });
                
                html.querySelector(".wizard-prev").style.display = this._wizardStep > 1 ? "inline-block" : "none";
                html.querySelector(".wizard-next").style.display = this._wizardStep < totalSteps ? "inline-block" : "none";
                html.querySelector(".wizard-save").style.display = this._wizardStep === totalSteps ? "inline-block" : "none";

                const progress = ((this._wizardStep - 1) / (totalSteps - 1)) * 100;
                html.querySelector(".aer-wizard-progress-bar").style.width = `${progress}%`;
            };

            html.querySelector(".wizard-next").addEventListener("click", () => {
                if (this._wizardStep < totalSteps) this._wizardStep++;
                updateWizardUI();
            });

            html.querySelector(".wizard-prev").addEventListener("click", () => {
                if (this._wizardStep > 1) this._wizardStep--;
                updateWizardUI();
            });

            html.querySelectorAll("input[name='wizardShape']").forEach(radio => {
                radio.addEventListener("change", (ev) => {
                    const normal = html.querySelector(".wizard-normal-settings");
                    const tactical = html.querySelector(".wizard-tactical-settings");
                    if (normal) normal.style.display = ev.target.value === "normal" ? "block" : "none";
                    if (tactical) tactical.style.display = ev.target.value === "tactical" ? "block" : "none";
                });
            });

            html.querySelectorAll("input[name='wizardSave']").forEach(radio => {
                radio.addEventListener("change", (ev) => {
                    html.querySelector(".wizard-save-settings").style.display = ev.target.value === "yes" ? "block" : "none";
                });
            });

            html.querySelectorAll("input[name='wizardPersist']").forEach(radio => {
                radio.addEventListener("change", (ev) => {
                    html.querySelector(".wizard-persist-settings").style.display = ev.target.value === "yes" ? "block" : "none";
                });
            });

            html.querySelectorAll("input[name='flags.aoe-easy-resolve.useCustomDamage']").forEach(checkbox => {
                checkbox.addEventListener("change", (ev) => {
                    const container = html.querySelector(".wizard-damage-settings");
                    if (container) container.style.display = ev.target.checked ? "block" : "none";
                    
                    html.querySelectorAll("input[name='flags.aoe-easy-resolve.useCustomDamage']").forEach(cb => {
                        cb.checked = ev.target.checked;
                    });
                });
            });

            html.querySelectorAll("input[name='flags.aoe-easy-resolve.useWizardEffects']").forEach(checkbox => {
                checkbox.addEventListener("change", (ev) => {
                    const container = html.querySelector(".wizard-effects-settings");
                    if (container) container.style.display = ev.target.checked ? "block" : "none";
                });
            });

            html.querySelectorAll("input[name='flags.aoe-easy-resolve.useCustomColor']").forEach(checkbox => {
                checkbox.addEventListener("change", (ev) => {
                    const picker = html.querySelector(".wizard-color-picker");
                    if (picker) picker.style.display = ev.target.checked ? "inline-block" : "none";
                });
            });

            updateWizardUI();
        }
    }

    async _onSubmit(event, form, formData) {
        const expanded = foundry.utils.expandObject(formData.object);
        let aoeFlags = expanded.flags?.[MODULE_ID] || {};
        const existingFlags = getBaseAoEFlags(this.item);
        
        const activeTab = this.element.querySelector('.aer-app-nav a.item.active')?.dataset?.tab || "wizard";
        
        if (activeTab === "wizard") {
            aoeFlags.provideTemplate = expanded.wizardShape === "normal";
            aoeFlags.enableMultiTarget = expanded.wizardShape === "multi";
            aoeFlags.tacticalDrawing = expanded.wizardShape === "tactical";
            aoeFlags.useOverride = expanded.wizardSave === "yes";
            if (expanded.wizardPersist === "no") aoeFlags.hazardDuration = "";
            
            aoeFlags.useWizardEffects = !!aoeFlags.useWizardEffects;
            aoeFlags.wizardEffects = aoeFlags.wizardEffects ? Object.values(aoeFlags.wizardEffects) : [];

            if (aoeFlags.damageParts && Object.keys(aoeFlags.damageParts).length > 0) {
                aoeFlags.damageParts = Object.values(aoeFlags.damageParts);
                aoeFlags.baseDamage = aoeFlags.damageParts
                    .filter(p => p.dice && p.die)
                    .map(p => `${p.dice}${p.die}${p.type ? `[${p.type}]` : ""}`)
                    .join(" + ");
            } else {
                aoeFlags.baseDamage = "";
            }
            
            // Preserve existing manual rules when saving from the Wizard
            const currentRules = Array.isArray(existingFlags.rules) ? existingFlags.rules : Object.values(existingFlags.rules || {});
            const manualRules = currentRules.filter(r => !r.isWizardRule);
            let generatedRules = [];
            if (aoeFlags.useWizardEffects && aoeFlags.wizardEffects.length > 0) {
                generatedRules = aoeFlags.wizardEffects.filter(e => e.slug).map(e => ({
                    context: "save",
                    outcome: e.outcome,
                    conditionUuid: e.slug,
                    conditionValue: e.value,
                    conditionDuration: e.duration,
                    isWizardRule: true,
                    alliance: "all",
                    promptSave: false
                }));
            }
            aoeFlags.rules = [...manualRules, ...generatedRules];
        } else {
            aoeFlags.provideTemplate = !!aoeFlags.provideTemplate;
            aoeFlags.enableMultiTarget = !!aoeFlags.enableMultiTarget;
            aoeFlags.tacticalDrawing = !!aoeFlags.tacticalDrawing;
            aoeFlags.useOverride = !!aoeFlags.useOverride;
            aoeFlags.baseDamage = aoeFlags.baseDamage || "";

            // Preserve Wizard effects and Wizard-generated rules when saving from Advanced
            aoeFlags.useWizardEffects = existingFlags.useWizardEffects || false;
            aoeFlags.wizardEffects = existingFlags.wizardEffects || [];

            let manualRules = [];
            if (aoeFlags.rules) {
                manualRules = Object.values(aoeFlags.rules).map(r => {
                    const cleanRule = {
                        ...r,
                        removeOnExit: !!r.removeOnExit,
                        promptSave: !!r.promptSave,
                        isPersistent: !!r.isPersistent,
                        isWizardRule: false
                    };
                    if (cleanRule.moveDirection && Number(cleanRule.moveDistance) > 0) {
                        cleanRule.forcedMovement = { direction: cleanRule.moveDirection, distance: Number(cleanRule.moveDistance) };
                    } else {
                        delete cleanRule.forcedMovement;
                    }
                    delete cleanRule.moveDirection;
                    delete cleanRule.moveDistance;

                    if (cleanRule.customEffectJson) {
                        try { cleanRule.customEffect = JSON.parse(cleanRule.customEffectJson); } catch (e) {}
                    }
                    delete cleanRule.customEffectJson;
                    return cleanRule;
                });
            }
            const currentRules = Array.isArray(existingFlags.rules) ? existingFlags.rules : Object.values(existingFlags.rules || {});
            const wizardRules = currentRules.filter(r => r.isWizardRule);
            aoeFlags.rules = [...manualRules, ...wizardRules];
        }

        aoeFlags.useCustomDamage = !!aoeFlags.useCustomDamage;
        aoeFlags.isAreaDamage = !!aoeFlags.isAreaDamage;
        aoeFlags.ignoreAoE = activeTab === "wizard"
    ? (existingFlags.ignoreAoE || false)
    : !!aoeFlags.ignoreAoE;
        aoeFlags.isBasicSave = !!aoeFlags.isBasicSave;
        aoeFlags.excludeCaster = !!aoeFlags.excludeCaster;
        aoeFlags.zoneHeight = aoeFlags.zoneHeight ?? "";
        aoeFlags.multipliers = aoeFlags.multipliers || existingFlags.multipliers || { criticalSuccess: "0", success: "0.5", failure: "1", criticalFailure: "2" };
        aoeFlags.persistentMultipliers = aoeFlags.persistentMultipliers || existingFlags.persistentMultipliers || { criticalSuccess: "0", success: "0", failure: "1", criticalFailure: "2" };
        aoeFlags.isSustained = activeTab === "wizard" ? (existingFlags.isSustained || false) : !!aoeFlags.isSustained;
        aoeFlags.sustainRetrigger = activeTab === "wizard" ? (existingFlags.sustainRetrigger || false) : !!aoeFlags.sustainRetrigger;
        aoeFlags.gmNote = activeTab === "wizard" ? (existingFlags.gmNote || "") : String(aoeFlags.gmNote || "").trim();
        aoeFlags.useCustomColor = !!aoeFlags.useCustomColor;
        aoeFlags.customColor = aoeFlags.customColor || existingFlags.customColor || "#ff5500";
        aoeFlags.variants = Array.isArray(existingFlags.variants) ? existingFlags.variants : Object.values(existingFlags.variants || {});
        delete aoeFlags._aerSource;
        delete aoeFlags._aerSourceModule;
        
        if (this.doc.documentName === "Macro") {
            const macroUpdate = {
                [`flags.${MODULE_ID}`]: aoeFlags,
                type: "script",
                command: `// Managed by AoE Easy Resolve (Edit via the AoE Wizard button)\nconst self = (this?.documentName === "Macro") ? this : await fromUuid("${this.doc.uuid}");\ngame.modules.get("${MODULE_ID}")?.api?.triggerMacro(self);`
            };
            if (!this.doc.img || this.doc.img === "icons/svg/dice-target.svg" || this.doc.img === "icons/svg/d20-black.svg") {
                macroUpdate.img = "icons/svg/target.svg";
            }
            await this.doc.update(macroUpdate);
            ui.notifications.success(`AoE Easy Resolve | Macro "${this.doc.name}" Saved.`);
        } else {
            await this.doc.update({ [`flags.${MODULE_ID}`]: aoeFlags });
            ui.notifications.success("AoE Easy Resolve | Configuration Saved.");
        }
    }

    async _onAddRule(event, target) {
        let manualRules = [];
        try {
            const fd = new FormDataExtended(this.element).object;
            const expanded = foundry.utils.expandObject(fd);
            if (expanded.flags?.[MODULE_ID]?.rules) {
                manualRules = Object.values(expanded.flags[MODULE_ID].rules);
            }
        } catch(e) {}
        
        manualRules.push({ context: "attack", outcome: "criticalSuccess", promptSave: false, trait: "", conditionUuid: "", conditionValue: "", conditionDuration: "", damageFormula: "", damageType: "", alliance: "all", removeOnExit: false, isWizardRule: false }); 
        
        const currentRules = Array.isArray(this.item.flags[MODULE_ID]?.rules) ? this.item.flags[MODULE_ID].rules : Object.values(this.item.flags[MODULE_ID]?.rules || {});
        const oldWizardRules = currentRules.filter(r => r.isWizardRule);
        
        await this.item.update({ [`flags.${MODULE_ID}.rules`]: [...manualRules, ...oldWizardRules] });
        this.render({force: true});
    }

    async _onDeleteRule(event, target) {
        const deleteIndex = target.dataset.index;
        let manualRules = [];
        try {
            const fd = new FormDataExtended(this.element).object;
            const expanded = foundry.utils.expandObject(fd);
            if (expanded.flags?.[MODULE_ID]?.rules) {
                const rulesObj = expanded.flags[MODULE_ID].rules;
                delete rulesObj[deleteIndex]; // Delete the exact HTML index requested
                manualRules = Object.values(rulesObj);
            }
        } catch(e) {}
        
        const currentRules = Array.isArray(this.item.flags[MODULE_ID]?.rules) ? this.item.flags[MODULE_ID].rules : Object.values(this.item.flags[MODULE_ID]?.rules || {});
        const oldWizardRules = currentRules.filter(r => r.isWizardRule);
        
        await this.item.update({ [`flags.${MODULE_ID}.rules`]: [...manualRules, ...oldWizardRules] });
        this.render({force: true});
    }

    async _onDeleteVariant(event, target) {
        const targetId = target.dataset.variantId;
        const existing = Array.isArray(this.item.flags[MODULE_ID]?.variants)
            ? [...this.item.flags[MODULE_ID].variants]
            : Object.values(this.item.flags[MODULE_ID]?.variants || {});
        const filtered = existing.filter(v => (v.id || v.label) !== targetId);
        await this.item.update({ [`flags.${MODULE_ID}.variants`]: filtered });
        this.render({ force: true });
    }

    async _onAddDamagePart(event, target) {
        let parts = Array.isArray(this.item.flags[MODULE_ID]?.damageParts) ? [...this.item.flags[MODULE_ID].damageParts] : Object.values(this.item.flags[MODULE_ID]?.damageParts || {});

        try {
            const fd = new FormDataExtended(this.element).object;
            const expanded = foundry.utils.expandObject(fd);
            if (expanded.flags?.[MODULE_ID]?.damageParts) parts = Object.values(expanded.flags[MODULE_ID].damageParts);
        } catch(e) {}
        
        parts.push({ dice: "", die: "d6", type: "" });
        await this.item.update({ 
            [`flags.${MODULE_ID}.damageParts`]: parts, 
            [`flags.${MODULE_ID}.useCustomDamage`]: true 
        });
        this.render({force: true});
    }

    async _onDeleteDamagePart(event, target) {
        const index = target.dataset.index;
        let parts = Array.isArray(this.item.flags[MODULE_ID]?.damageParts) ? [...this.item.flags[MODULE_ID].damageParts] : Object.values(this.item.flags[MODULE_ID]?.damageParts || {});
        try {
            const fd = new FormDataExtended(this.element).object;
            const expanded = foundry.utils.expandObject(fd);
            if (expanded.flags?.[MODULE_ID]?.damageParts) parts = Object.values(expanded.flags[MODULE_ID].damageParts);
        } catch(e) {}
        
        parts.splice(index, 1);
        await this.item.update({ 
            [`flags.${MODULE_ID}.damageParts`]: parts, 
            [`flags.${MODULE_ID}.useCustomDamage`]: true 
        });
        this.render({force: true});
    }

    async _onAddWizardEffect(event, target) {
        let effects = Array.isArray(this.item.flags[MODULE_ID]?.wizardEffects) ? [...this.item.flags[MODULE_ID].wizardEffects] : Object.values(this.item.flags[MODULE_ID]?.wizardEffects || {});
        try {
            const fd = new FormDataExtended(this.element).object;
            const expanded = foundry.utils.expandObject(fd);
            if (expanded.flags?.[MODULE_ID]?.wizardEffects) effects = Object.values(expanded.flags[MODULE_ID].wizardEffects);
        } catch(e) {}
        
        effects.push({ slug: "frightened", value: 1, duration: "", outcome: "failure" });
        await this.item.update({ 
            [`flags.${MODULE_ID}.wizardEffects`]: effects, 
            [`flags.${MODULE_ID}.useWizardEffects`]: true 
        });
        this.render({force: true});
    }

    async _onDeleteWizardEffect(event, target) {
        const index = target.dataset.index;
        let effects = Array.isArray(this.item.flags[MODULE_ID]?.wizardEffects) ? [...this.item.flags[MODULE_ID].wizardEffects] : Object.values(this.item.flags[MODULE_ID]?.wizardEffects || {});
        try {
            const fd = new FormDataExtended(this.element).object;
            const expanded = foundry.utils.expandObject(fd);
            if (expanded.flags?.[MODULE_ID]?.wizardEffects) effects = Object.values(expanded.flags[MODULE_ID].wizardEffects);
        } catch(e) {}
        
        effects.splice(index, 1);
        await this.item.update({ 
            [`flags.${MODULE_ID}.wizardEffects`]: effects, 
            [`flags.${MODULE_ID}.useWizardEffects`]: true 
        });
        this.render({force: true});
    }

    async _onToggleWizard(event, target) {
        const current = this.item.getFlag(MODULE_ID, "wizardMode") ?? game.settings.get(MODULE_ID, "defaultToWizard");
        await this.item.setFlag(MODULE_ID, "wizardMode", !current);
        this.render({ force: true });
    }
    _onClose(options) {
        super._onClose(options);
        this._wizardStep = 1;
        AoEItemConfigApp.instances.delete(this.item.uuid);
    }
}

// --- APPLICATION V2 DAMAGE MATH AUDIT SHEET ---
class AoEDamageAuditApp extends HandlebarsApplicationMixin(ApplicationV2) {
    static instances = new Map();

    constructor(messageId, tokenId, record) {
        const key = `${messageId}-${tokenId}`;
        super({ id: `aer-audit-${key}` });
        this.auditKey = key;
        this.messageId = messageId;
        this.tokenId = tokenId;
        this.record = record;
        AoEDamageAuditApp.instances.set(key, this);
    }

    get title() {
        const displayName = shouldMaskEnemyName(this.tokenId, this.record) ? "Unknown Creature" : (this.record?.tokenName || "Target");
        return `Damage Audit: ${displayName}`;
    }

    static DEFAULT_OPTIONS = {
        window: {
            title: "AoE Damage Math Audit",
            icon: "fas fa-calculator",
            resizable: true
        },
        position: { width: 450, height: 540 },
        actions: {
            closeAudit: function() { this.close(); }
        }
    };

    static PARTS = {
        audit: { template: `modules/${MODULE_ID}/templates/damage-audit.hbs` }
    };

    static async show(messageId, tokenId) {
        const perms = getClientReceiptPermissions(tokenId);
        if (!perms.canPopout) return;

        const msg = game.messages.get(messageId);
        const record = msg?.getFlag(MODULE_ID, "receiptData")?.[tokenId];
        if (!record) return ui.notifications.warn("AoE Easy Resolve | No detailed math record stored for this row.");

        const key = `${messageId}-${tokenId}`;
        let app = this.instances.get(key);
        if (app) {
            app.record = record;
            return app.render(true, { focus: true });
        }
        app = new this(messageId, tokenId, record);
        return app.render(true);
    }

    async _prepareContext(options) {
        const r = this.record;
        const showDefenseSteps = r.mode === "damage";
        const hasReconciliationDelta = showDefenseSteps && (r.reconciliationDelta || 0) !== 0;
        const hasOverkill = showDefenseSteps && (r.overkill || 0) > 0;
        const hasModifiersStep = showDefenseSteps && ((r.otherUpdates?.length > 0) || hasReconciliationDelta || hasOverkill);

        let finalStepNum = 3;
        if (showDefenseSteps) finalStepNum = hasModifiersStep ? 5 : 4;

        const badgeMap = {
            criticalSuccess: "Crit Success",
            success: "Success",
            failure: "Failure",
            criticalFailure: "Crit Failure"
        };
        let outcomeBadge = r.isNoSave ? "Auto-Hit" : (badgeMap[r.dos] || "Resolved");
        let badgeClass = r.isNoSave ? "failure" : (r.dos || "neutral");
        if (r.mode === "heal") { outcomeBadge = "Healing"; badgeClass = "heal"; }
        else if (r.mode === "immune") { outcomeBadge = "Immune"; badgeClass = "neutral"; }
        else if (r.mode === "effectOnly") { outcomeBadge = "Effect"; badgeClass = "neutral"; }

        const hpDelta = r.hpDelta || 0;
        const tempDelta = r.tempDelta || 0;
        const hpDeltaDisplay = hpDelta > 0 ? `+${hpDelta} HP` : (hpDelta < 0 ? `${hpDelta} HP` : "0 HP");
        const tempDeltaDisplay = tempDelta > 0 ? `+${tempDelta} Temp` : `${tempDelta} Temp`;

        return {
            ...r,
            tokenName: shouldMaskEnemyName(this.tokenId, this.record) ? "Unknown Creature" : r.tokenName,
            outcomeBadge,
            badgeClass,
            hasRolled: r.rolledInstances?.length > 0,
            hasScaled: r.scaledInstances?.length > 0,
            showDefenseSteps,
            hasIwr: r.iwrEntries?.length > 0,
            hasModifiersStep,
            hasReconciliationDelta,
            isPositiveDelta: (r.reconciliationDelta || 0) > 0,
            reconciliationDisplay: (r.reconciliationDelta || 0) > 0 ? `+${r.reconciliationDelta}` : `${r.reconciliationDelta}`,
            hasOverkill,
            finalStepNum,
            tempChanged: tempDelta !== 0,
            hpChanged: hpDelta !== 0,
            isHealMode: r.mode === "heal",
            hpDeltaDisplay,
            tempDeltaDisplay,
            hasEffects: (r.appliedConditions?.length > 0) || (r.appliedPersistent?.length > 0)
        };
    }

    _onClose(options) {
        super._onClose(options);
        AoEDamageAuditApp.instances.delete(this.auditKey);
    }
}

// --- ITEM & MACRO SHEET INJECTION (THE CLEAN ENTRY POINTS) ---
Hooks.on("getItemSheetHeaderButtons", (app, buttons) => {
    if (!["spell", "feat", "action", "consumable", "weapon", "equipment", "melee"].includes(app.item.type)) return;
    buttons.unshift({
        label: "AoE",
        class: "aoe-config-header-btn",
        icon: "fas fa-bullseye",
        onclick: () => AoEItemConfigApp.show(app.item)
    });
});

Hooks.on("renderMacroConfig", (app, element) => {
    const el = element instanceof HTMLElement ? element : element?.[0];
    if (!el || el.querySelector(".aer-macro-wizard-btn")) return;

    const macro = app.document || app.object;
    if (!macro) return;

    const isConfigured = !!(macro.flags?.[MODULE_ID]?.provideTemplate || macro.flags?.[MODULE_ID]?.enableMultiTarget || macro.flags?.[MODULE_ID]?.tacticalDrawing);
    const btnLabel = isConfigured ? "Edit AoE Wizard" : "AoE Wizard";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "aer-macro-wizard-btn";
    btn.style.cssText = "flex: 0 0 auto; width: auto; padding: 0 10px; background: var(--aer-accent-purple, #9b59b6); color: white; border: 1px solid rgba(255,255,255,0.2); margin-left: 6px; cursor: pointer;";
    btn.innerHTML = `<i class="fas fa-bullseye"></i> ${btnLabel}`;

    const typeSelect = el.querySelector('select[name="type"]');
    if (typeSelect?.parentElement) {
        typeSelect.parentElement.appendChild(btn);
    } else {
        const form = el.querySelector("form") || el;
        form.prepend(btn);
    }

    btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        const formName = el.querySelector('input[name="name"]')?.value?.trim();
        const formImg = el.querySelector('[name="img"]')?.value?.trim();

        let targetMacro = macro;
        if (!targetMacro.id || !game.macros.has(targetMacro.id)) {
            const createData = targetMacro.toObject();
            if (formName) createData.name = formName;
            if (formImg) createData.img = formImg;
            createData.type = "script";
            targetMacro = await Macro.create(createData);
        } else {
            let quickUpdates = {};
            if (formName && formName !== targetMacro.name) quickUpdates.name = formName;
            if (formImg && formImg !== targetMacro.img) quickUpdates.img = formImg;
            if (Object.keys(quickUpdates).length > 0) await targetMacro.update(quickUpdates);
        }

        await app.close();
        AoEItemConfigApp.show(targetMacro);
    });
});

Hooks.on("renderItemSheet", async (app, html, data) => {
    if (!["spell", "feat", "action", "consumable", "weapon", "equipment", "melee"].includes(app.item.type)) return;
    
    const flags = getBaseAoEFlags(app.item);
    const rulesCount = Array.isArray(flags.rules) ? flags.rules.length : Object.keys(flags.rules || {}).length;
    const variantsCount = Array.isArray(flags.variants) ? flags.variants.length : Object.keys(flags.variants || {}).length;
    const hasZone = flags.hazardDuration || flags.terrainEffect === "difficult" || flags.terrainEffect === "greater";
    const isConfigured = flags.useOverride || flags.useCustomDamage || flags.provideTemplate || rulesCount > 0 || variantsCount > 0 || flags.enableMultiTarget || flags.isAreaDamage || hasZone || !!flags.isSustained || !!flags.gmNote;
    
    const $html = html instanceof jQuery ? html : $(html);
    let insertTarget = $html.find(".tab[data-tab='details']");
    if (insertTarget.length === 0) insertTarget = $html.find("form");

    let pills = [];
    const geoPillColor = (flags.useCustomColor && flags.customColor) ? flags.customColor : "#8e44ad";

    if (flags.provideTemplate) {
        const tType = flags.templateType ? flags.templateType.charAt(0).toUpperCase() + flags.templateType.slice(1) : "Burst";
        const tDist = flags.templateDistance || 15;
        pills.push(`<span style="background: ${geoPillColor}; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold; text-shadow: 1px 1px 1px rgba(0,0,0,0.4);">${tDist} ft ${tType}</span>`);
    } else if (flags.enableMultiTarget) {
        pills.push(`<span style="background: ${geoPillColor}; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold; text-shadow: 1px 1px 1px rgba(0,0,0,0.4);">Multi-Target</span>`);
    } else if (flags.tacticalDrawing) {
        pills.push(`<span style="background: ${geoPillColor}; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold; text-shadow: 1px 1px 1px rgba(0,0,0,0.4);">Tactical Shape</span>`);
    }

    if (flags.useOverride) {
        const sType = flags.saveType ? flags.saveType.charAt(0).toUpperCase() + flags.saveType.slice(1) : "Reflex";
        const sDC = flags.dcType === "custom" && flags.saveDC ? flags.saveDC : (flags.dcType ? flags.dcType.charAt(0).toUpperCase() + flags.dcType.slice(1) : "Highest");
        const basicText = flags.isBasicSave !== false ? "basic " : "";
        pills.push(`<span style="background: #3498db; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;">DC ${sDC} ${basicText}${sType}</span>`);
    } else if (app.item.system?.defense?.save?.statistic) {
        const stat = app.item.system.defense.save.statistic;
        const sType = stat.charAt(0).toUpperCase() + stat.slice(1);
        const sDC = app.item.system.defense.save.dc?.value || "Highest";
        const basicText = app.item.system.defense.save.basic ? "basic " : "";
        pills.push(`<span style="background: #3498db; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;">DC ${sDC} ${basicText}${sType} (Native)</span>`);
    }

    if (flags.useCustomDamage && flags.baseDamage) {
        pills.push(`<span style="background: #e74c3c; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;">${flags.baseDamage} damage</span>`);
    } else if (app.item.system?.damage && Object.keys(app.item.system.damage).length > 0) {
        pills.push(`<span style="background: #e74c3c; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;">Native Damage</span>`);
    }

    if (rulesCount > 0) {
        pills.push(`<span style="background: #2ecc71; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;">Additional Effects</span>`);
    }

    if (hasZone) {
        pills.push(`<span style="background: #f1c40f; color: black; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;">Hazard Zone</span>`);
    }

    if (variantsCount > 0) {
        pills.push(`<span style="background: #9b59b6; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;">${variantsCount} Variants</span>`);
    }

    if (flags._aerSource === "preset") {
        pills.unshift(`<span style="background: #16a085; color: white; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;" title="Using built-in experimental preset. Click Configure to save a custom override.">Preset (Exp.)</span>`);
    } else if (flags._aerSource === "module") {
        pills.unshift(`<span style="background: #2c3e50; color: #ecf0f1; padding: 2px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold;" title="Handled by companion module (${flags._aerSourceModule}).">Module Managed</span>`);
    }

    const bannerHtml = `
        <div class="aoe-summary-banner" style="border: 1px solid #7a7971; border-radius: 4px; padding: 8px; margin-bottom: 10px; background: rgba(0,0,0,0.05); display: flex; justify-content: space-between; align-items: center;">
            <div style="display: flex; gap: 6px; flex-wrap: wrap; align-items: center;">
                <i class="fas fa-bullseye" style="font-size: 1.2em; color: #7a7971; margin-right: 4px;"></i>
                ${!isConfigured ? `<span style="color: #777; font-style: italic; font-size: 0.9em;">System Default (No AoE Overrides)</span>` : pills.join("")}
            </div>
            <button type="button" class="aoe-config-launch-btn" style="flex: 0 0 auto; width: auto; padding: 0 10px; height: 26px; line-height: 24px; font-size: 0.9em;"><i class="fas fa-cogs"></i> Configure</button>
        </div>
    `;
    
    insertTarget.prepend(bannerHtml);
    $html.find(".aoe-config-launch-btn").on("click", (ev) => {
        ev.preventDefault();
        AoEItemConfigApp.show(app.item);
    });
});

// --- CHAT MESSAGE ROUTER & AUTO-APPLY ---
Hooks.on("createChatMessage", async (message, options, userId) => {
    if (game.settings.get(MODULE_ID, "disableAutomation")) return;
    const flags = message.flags[MODULE_ID];

    if (message.isAuthor) {
        const sysFlags = getSystemFlags(message);
        const context = sysFlags.context;
        if (!context) return;

        if (context.type === "saving-throw") {
            const actor = message.actor;
            if (actor) {
                const recentAoEMsgs = game.messages.filter(m => {
                    if (Date.now() - m.timestamp > 1800000) return false; 
                    
                    const f = m.flags[MODULE_ID];
                    if (!f || f.pendingReview) return false;
                    return f.targets && Object.values(f.targets).some(t => {
                        const tok = canvas.tokens.get(t.id);
                        return tok && tok.actor?.id === actor.id && !t.hasRolled && !t.hasApplied;
                    });
                }).sort((a, b) => b.timestamp - a.timestamp);

                if (recentAoEMsgs.length > 0) {
                    const targetMessage = recentAoEMsgs[0];
                    const aoeData = targetMessage.flags[MODULE_ID];
                    
                    const targetData = Object.values(aoeData.targets).find(t => {
                        const tok = canvas.tokens.get(t.id);
                        return tok && tok.actor?.id === actor.id && !t.hasRolled && !t.hasApplied;
                    });

                    if (targetData) {
                        const tokenId = targetData.id;
                        const roll = message.rolls?.[0];
                        
                        if (roll) {
                            let d20 = 10;
                            const d20Term = roll.terms?.find(t => t.faces === 20);
                            if (d20Term) d20 = d20Term.results?.[0]?.result ?? d20Term.total ?? 10;
                            else if (roll.dice?.[0]) d20 = roll.dice[0].results?.[0]?.result ?? roll.dice[0].total ?? 10;
                            
                            const modifier = roll.total - d20;
                            const saveType = context.saveType || aoeData.saveType; 
                            const rollTooltip = buildRollTooltip(actor, saveType, roll, d20, modifier);
                            
                            const rawDosValue = getUnadjustedDos(roll.total, aoeData.saveDC, d20);
                            let finalDosValue = roll.degreeOfSuccess ?? roll.options?.degreeOfSuccess ?? context.outcome;
                            
                            const dosMap = { 0: "criticalFailure", 1: "failure", 2: "success", 3: "criticalSuccess", "criticalFailure": "criticalFailure", "failure": "failure", "success": "success", "criticalSuccess": "criticalSuccess" };
                            let dos = dosMap[finalDosValue] || dosMap[rawDosValue] || "success";
                            let unadjustedDos = rawDosValue !== undefined ? dosMap[rawDosValue] : dos;

                            setTimeout(async () => { try { await message.delete(); } catch(e){} }, 100);

                            window.aoeEasyResolveRoute("updateSaveRoll", {
                                messageId: targetMessage.id,
                                tokenId: tokenId,
                                rollTotal: roll.total,
                                rollFormula: roll.formula,
                                rollTooltip: rollTooltip,
                                dos: dos,
                                unadjustedDos: unadjustedDos,
                                hasUsedHeroPoint: false,
                                hasCover: false
                            });
                            
                            ui.notifications.info(`AoE Easy Resolve | Intercepted save for ${actor.name}.`);
                            return; 
                        }
                    }
                }
            }
        }

        if (context.type === "damage-roll") {
            const itemUuid = message.item?.uuid || sysFlags.origin?.uuid;
            if (itemUuid) {
                const recentAoEMsgs = game.messages.filter(m => {
                    if (Date.now() - m.timestamp > 1800000) return false; 
                    
                    const f = m.flags[MODULE_ID];
                    if (!f || f.pendingReview) return false;
                    return f.itemUuid === itemUuid && (f.damageTotal === undefined || f.damageTotal === null);
                }).sort((a, b) => b.timestamp - a.timestamp);

                if (recentAoEMsgs.length > 0) {
                    const targetMessage = recentAoEMsgs[0];
                    const dRoll = message.rolls?.[0];
                    
                    if (dRoll) {
                        const damageJSON = JSON.stringify(dRoll.toJSON());
                        const damageTotal = dRoll.total;
                        const damageFormula = dRoll.formula;

                        let tooltipParts = [];
                        if (dRoll.instances) {
                            dRoll.instances.forEach(inst => {
                                let type = inst.type ? inst.type.charAt(0).toUpperCase() + inst.type.slice(1) : "Untyped";
                                let formula = inst.formula || inst.head?.expression || "";
                                let diceRolls = [];
                                inst.dice?.forEach(d => {
                                    diceRolls.push(`[${d.results.map(r => r.result).join(",")}]`);
                                });
                                let diceStr = diceRolls.length > 0 ? ` (Rolls: ${diceRolls.join(", ")})` : "";
                                tooltipParts.push(`<strong>${type}</strong>: ${formula}${diceStr}`);
                            });
                        } else if (dRoll.dice) {
                            dRoll.dice.forEach(d => tooltipParts.push(`d${d.faces}: [${d.results.map(r => r.result).join(", ")}]`));
                        }
                        
                        let dmgMsg = message;
                        if (sysFlags.modifiers) {
                            const mods = sysFlags.modifiers.filter(m => m.enabled && !m.ignored);
                            if (mods.length > 0) {
                                tooltipParts.push(`<hr style="margin: 3px 0; border-color: #777;">`);
                                mods.forEach(m => {
                                    let sign = m.modifier >= 0 ? "+" : "";
                                    tooltipParts.push(`<span style="color: #4ade80;">${m.label}</span>: ${sign}${m.modifier} ${m.type || ""}`);
                                });
                            }
                        }
                        
                        const damageTooltip = tooltipParts.length > 0 ? tooltipParts.join("<br>") : damageFormula;

                        let breakdownArr = [];
                        if (dRoll.instances) {
                            dRoll.instances.forEach(i => {
                                const type = i.type || "untyped";
                                const cleanType = type.charAt(0).toUpperCase() + type.slice(1);
                                breakdownArr.push(`${i.total} ${cleanType}`);
                            });
                        }
                        const damageBreakdown = breakdownArr.length > 0 ? breakdownArr.join(", ") : damageTotal;

                        setTimeout(async () => { try { await message.delete(); } catch(e){} }, 100);

                        window.aoeEasyResolveRoute("updateDamageRoll", {
                            messageId: targetMessage.id,
                            damageJSON: damageJSON,
                            damageTotal: damageTotal,
                            damageBreakdown: damageBreakdown,
                            damageFormula: damageFormula,
                            damageTooltip: damageTooltip
                        });
                        
                        ui.notifications.info(`AoE Easy Resolve | Intercepted damage roll for ${message.item?.name || "spell"}.`);
                        return; 
                    }
                }
            }
        }

        // --- ORIGINAL ATTACK ROUTER ---
        if (context.type === "attack-roll") {
            const outcome = context.outcome; 
            if (!outcome) return;

            const item = message.item;
            if (!item) return;

            const targets = Array.from(game.user.targets);
            await executeEffectRules(targets, "attack", outcome, item, message.actor);
        }
    }
});

// --- CHAT CARD INTERACTIVITY ---
Hooks.on("renderChatMessageHTML", (message, html, data) => {
    if (message.getFlag(MODULE_ID, "isMacroLauncher")) {
        const $msgEl = html instanceof jQuery ? html : $(html);
        $msgEl.hide();
        if (message.isAuthor && !message._aerLauncherFired) {
            message._aerLauncherFired = true;
            setTimeout(() => {
                const macroBtn = $msgEl.find(".aer-macro-launcher a, .aer-macro-launcher button, .aer-macro-launcher [data-pf2-action]").first()[0];
                if (macroBtn) {
                    macroBtn.dispatchEvent(new MouseEvent("click", { view: window, bubbles: true, cancelable: true }));
                } else {
                    ui.notifications.warn("AoE Easy Resolve | Could not trigger template placement from macro.");
                }
                setTimeout(async () => { try { await message.delete(); } catch (e) {} }, 150);
            }, 50);
        }
        return;

    }
    if (message.getFlag(MODULE_ID, "isSustainPrompt")) {
        const $msgEl = html instanceof jQuery ? html : $(html);
        const sData = message.flags[MODULE_ID];
        const canControl = game.user.isGM || (sData.casterUserId && sData.casterUserId === game.user.id);
        if (!canControl) {
            $msgEl.find(".aer-sustain-action-btn").prop("disabled", true);
            return;
        }
        $msgEl.find(".aer-sustain-action-btn").off("click").on("click", (ev) => {
            ev.preventDefault();
            const subAction = ev.currentTarget.dataset.sustainAction;
            $msgEl.find(".aer-sustain-action-btn").prop("disabled", true);
            window.aoeEasyResolveRoute("sustainRegionAction", {
                messageId: message.id,
                sceneId: sData.sceneId,
                regionId: sData.regionId,
                subAction
            });
        });
        return;
    }

    const item = message.item;
    const flags = getBaseAoEFlags(item);

    const msgSysFlags = getSystemFlags(message);
    const contextType = msgSysFlags.context?.type;
    const isRollCard = message.isRoll || message.rolls?.length > 0 || (contextType && !["spell-cast", "item-chat", "area-fire", "auto-fire"].includes(contextType));
    const isTactical = flags.tacticalDrawing || false;
    
    const $html = html instanceof jQuery ? html : $(html);
    

    if (item && !isRollCard && !flags.ignoreAoE) {
        if ($html.find(".er-template-toolbar").length === 0) {
            const rawVariants = Array.isArray(flags.variants) ? flags.variants : Object.values(flags.variants || {});
            const validVariants = rawVariants.filter(v => v && (v.id || v.label));
            const hasTemplateTools = flags.provideTemplate || isTactical;
            const hasMultiTarget = flags.enableMultiTarget;

            if (validVariants.length > 0) {
                const esc = foundry.utils.escapeHTML ?? (t => String(t));
                const getVariantIcon = (v) => {
                    if (v.enableMultiTarget) return "fa-bullseye";
                    if (v.tacticalDrawing) return "fa-stamp";
                    const st = v.templateType || "circle";
                    if (st === "cone") return "fa-play";
                    if (st === "ray" || st === "line") return "fa-ruler-horizontal";
                    if (st === "emanation") return "fa-dot-circle";
                    return "fa-circle";
                };
                const formatVariantMeta = (v) => {
                    const parts = [];
                    if (v.enableMultiTarget) parts.push("Targets");
                    else if (v.tacticalDrawing) parts.push("Tactical");
                    else if (v.templateType) {
                        const shapeNames = { circle: "Burst", burst: "Burst", cone: "Cone", ray: "Line", line: "Line", emanation: "Emanation" };
                        const sName = shapeNames[v.templateType] || titleCaseLabel(v.templateType);
                        parts.push(v.templateDistance ? `${v.templateDistance} ft ${sName}` : sName);
                    }
                    if (v.noSave) parts.push("No Save");
                    else if (v.saveType) parts.push(titleCaseLabel(v.saveType));
                    return parts.length > 0 ? ` (${parts.join(" / ")})` : "";
                };

                let toolbarHtml = `<div class="er-template-toolbar aer-variant-toolbar">`;
                if (validVariants.length <= 3) {
                    for (const v of validVariants) {
                        const vId = esc(v.id || v.label);
                        const vLabel = esc(v.label || v.id);
                        const meta = esc(formatVariantMeta(v));
                        toolbarHtml += `<button type="button" class="aer-variant-btn" data-variant-id="${vId}" title="${vLabel}${meta}"><i class="fas ${getVariantIcon(v)}"></i> ${vLabel}</button>`;
                    }
                } else {
                    const optionsHtml = validVariants.map(v => {
                        const vId = esc(v.id || v.label);
                        const vLabel = esc(v.label || v.id);
                        const meta = esc(formatVariantMeta(v));
                        return `<option value="${vId}">${vLabel}${meta}</option>`;
                    }).join("");
                    toolbarHtml += `
                        <div class="aer-variant-picker">
                            <select class="aer-variant-select">${optionsHtml}</select>
                            <button type="button" class="aer-variant-launch-btn" title="Place / Resolve Selected Variant"><i class="fas fa-bullseye"></i> Use</button>
                        </div>
                    `;
                }
                toolbarHtml += `</div>`;
                $html.find(".message-content").append(toolbarHtml);

                const launchVariant = async (variantId, anchorEl) => {
                    const vFlags = getEffectiveAoEFlags(item, variantId);
                    const vLabel = vFlags._variantLabel || variantId;
                    const castLevel = resolveCastRank(item, message);

                    let finalDC = vFlags.useOverride
                        ? getSystemSaveDC(item, vFlags.dcType, vFlags.saveDC)
                        : (item.system?.defense?.save?.dc?.value || getSystemSaveDC(item, "spell"));
                    let finalType = vFlags.useOverride ? vFlags.saveType : (item.system?.defense?.save?.statistic || null);

                    if (!finalDC && !vFlags.noSave) {
                        const dcMatch = $html.text().match(/DC\s*(\d+)/i);
                        if (dcMatch) finalDC = parseInt(dcMatch[1], 10);
                    }
                    if (!finalType && !vFlags.noSave) {
                        const cardText = $html.text().toLowerCase();
                        if (cardText.includes("fortitude")) finalType = "fortitude";
                        else if (cardText.includes("will")) finalType = "will";
                        else finalType = "reflex";
                    }

                    const isBasicSave = vFlags.useOverride ? (vFlags.isBasicSave ?? true) : (item.system?.defense?.save?.basic ?? true);
                    const cardTitle = `${item.name} (${vLabel})`;
                    const durVal = vFlags.hazardDuration || (vFlags.isSustained ? "sustained" : null);

                    window.aoeEasyResolveCache = {
                        item: item,
                        variantId: variantId,
                        name: cardTitle,
                        dc: vFlags.noSave ? null : finalDC,
                        type: finalType || "reflex",
                        isBasicSave: isBasicSave,
                        hazardDuration: durVal,
                        originMessageId: message.id,
                        castLevel: castLevel
                    };

                    if (vFlags.enableMultiTarget) {
                        const targets = Array.from(game.user.targets);
                        if (targets.length === 0) {
                            window.aoeEasyResolveCache = null;
                            return ui.notifications.warn("AoE Easy Resolve | You must target tokens on the canvas first!");
                        }
                        window.aoeEasyResolveCache = null;
                        await generateTemplateCard(null, {
                            itemName: cardTitle,
                            saveType: finalType || "reflex",
                            saveDC: vFlags.noSave ? null : finalDC,
                            isBasicSave: isBasicSave,
                            originItem: item,
                            variantId: variantId,
                            hazardDamage: vFlags.hazardDamage || null,
                            hazardDuration: durVal,
                            originMessageId: message.id,
                            castLevel: castLevel,
                            preselectedTargets: targets
                        });
                        return;
                    }

                    if (vFlags.tacticalDrawing) {
                        const parsedBlocks = parseInt(vFlags.tacticalBlocks);
                        if (!isNaN(parsedBlocks) && parsedBlocks > 0) {
                            startTacticalStampMode(item, vFlags, castLevel);
                        } else {
                            canvas.regions.activate();
                            setTimeout(() => {
                                if (typeof ui.controls?.initialize === "function") {
                                    ui.controls.initialize({ control: "regions", tool: "polygon" });
                                }
                            }, 100);
                            ui.notifications.info(`AoE Easy Resolve | Draw the tactical shape for ${vLabel}.`);
                        }
                        return;
                    }

                    const rawShape = vFlags.templateType || "circle";
                    const shapeMap = { circle: "burst", burst: "burst", cone: "cone", ray: "line", line: "line", emanation: "emanation" };
                    const shapeType = shapeMap[rawShape] || "burst";
                    const targetDistance = vFlags.templateDistance || 15;

                    const linkText = `@Template[type:${shapeType}|distance:${targetDistance}]`;
                    const enriched = await TextEditor.enrichHTML(`<div>${linkText}</div>`, { async: true });

                    const ghostContainer = document.createElement("div");
                    ghostContainer.style.display = "none";
                    ghostContainer.innerHTML = typeof enriched === "string" ? enriched : enriched.outerHTML;
                    (anchorEl?.parentNode || $html[0]).appendChild(ghostContainer);

                    const ghostBtn = ghostContainer.querySelector("a, button, [data-pf2-action]") || ghostContainer.firstElementChild?.firstElementChild;
                    if (ghostBtn) ghostBtn.dispatchEvent(new MouseEvent("click", { view: window, bubbles: true, cancelable: true }));
                    setTimeout(() => ghostContainer.remove(), 100);
                };

                $html.find(".aer-variant-btn").off("click").on("click", async (ev) => {
                    ev.preventDefault();
                    await launchVariant(ev.currentTarget.dataset.variantId, ev.currentTarget);
                });

                $html.find(".aer-variant-launch-btn").off("click").on("click", async (ev) => {
                    ev.preventDefault();
                    const selectedId = $html.find(".aer-variant-select").val();
                    if (selectedId) await launchVariant(selectedId, ev.currentTarget);
                });
            } else if (hasTemplateTools || hasMultiTarget) {
                let buttonsHtml = `<div class="er-template-toolbar" style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px;">`;
                
                if (flags.provideTemplate) {
                    const shapeType = flags.templateType || "circle";
                    if (shapeType === "circle" || shapeType === "burst") {
                        buttonsHtml += `<button type="button" class="er-draw-shape-btn" data-shape="burst" style="flex: 1; border: 1px solid #7a7971; background: rgba(0,0,0,0.1);"><i class="fas fa-circle"></i> Burst</button>`;
                    } else if (shapeType === "cone") {
                        buttonsHtml += `<button type="button" class="er-draw-shape-btn" data-shape="cone" style="flex: 1; border: 1px solid #7a7971; background: rgba(0,0,0,0.1);"><i class="fas fa-play"></i> Cone</button>`;
                    } else if (shapeType === "ray" || shapeType === "line") {
                        buttonsHtml += `<button type="button" class="er-draw-shape-btn" data-shape="line" style="flex: 1; border: 1px solid #7a7971; background: rgba(0,0,0,0.1);"><i class="fas fa-ruler-horizontal"></i> Line</button>`;
                    } else if (shapeType === "emanation") {
                        buttonsHtml += `<button type="button" class="er-draw-shape-btn" data-shape="emanation" style="flex: 1; border: 1px solid #7a7971; background: rgba(0,0,0,0.1);"><i class="fas fa-dot-circle"></i> Emanation</button>`;
                    }
                }
                
                if (isTactical) {
                    buttonsHtml += `
                      <button type="button" class="er-draw-rect-btn" title="Stamp Contiguous Squares" style="flex: 1; border: 1px solid #7a7971; background: rgba(0,0,0,0.1);"><i class="fas fa-stamp"></i> Stamp</button>
                      <button type="button" class="er-draw-poly-btn" title="Freehand Shape" style="flex: 1; border: 1px solid #7a7971; background: rgba(0,0,0,0.1);"><i class="fas fa-draw-polygon"></i> Free</button>
                    `;
                }
                
                if (hasMultiTarget) {
                    buttonsHtml += `
                        <button type="button" class="er-resolve-targets-btn" title="Resolve on currently targeted tokens" style="flex: 1; border: 1px solid #7a7971; background: rgba(0,0,0,0.1);"><i class="fas fa-bullseye"></i> Resolve Targets</button>
                    `;
                }
                buttonsHtml += `</div>`;
                
                $html.find(".message-content").append(buttonsHtml);
            }

            const prepCache = () => {
                let finalDC = flags.useOverride 
                ? getSystemSaveDC(item, flags.dcType, flags.saveDC) 
                : (item.system?.defense?.save?.dc?.value || getSystemSaveDC(item, "spell"));
                let finalType = flags.useOverride ? flags.saveType : (item.system?.defense?.save?.statistic || null);

                if (!finalDC) {
                    const dcMatch = $html.text().match(/DC\s*(\d+)/i);
                    if (dcMatch) finalDC = parseInt(dcMatch[1], 10);
                }
                if (!finalType) {
                    const cardText = $html.text().toLowerCase();
                    if (cardText.includes("fortitude")) finalType = "fortitude";
                    else if (cardText.includes("will")) finalType = "will";
                    else finalType = "reflex"; 
                }

                window.aoeEasyResolveCache = {
                    item: item, name: item.name,
                    dc: finalDC, type: finalType,
                    hazardDuration: flags.hazardDuration || null,
                    originMessageId: message.id,
                    castLevel: resolveCastRank(item, message)
                };
            };

            $html.find(".er-draw-shape-btn").off("click").on("click", async (ev) => {
                ev.preventDefault();
                prepCache();
                const shapeType = $(ev.currentTarget).data("shape");
                const targetDistance = flags.templateDistance || 15;

                const linkText = `@Template[type:${shapeType}|distance:${targetDistance}]`;
                const enriched = await TextEditor.enrichHTML(`<div>${linkText}</div>`, { async: true });
                
                const ghostContainer = document.createElement("div");
                ghostContainer.style.display = "none";
                ghostContainer.innerHTML = typeof enriched === "string" ? enriched : enriched.outerHTML;
                ev.currentTarget.parentNode.appendChild(ghostContainer);
                
                const ghostBtn = ghostContainer.firstElementChild?.firstElementChild;
                if (ghostBtn) ghostBtn.dispatchEvent(new MouseEvent('click', { view: window, bubbles: true, cancelable: true }));
                setTimeout(() => ghostContainer.remove(), 100);
            });

            $html.find(".er-draw-poly-btn").off("click").on("click", async (ev) => {
                ev.preventDefault();
                prepCache();
                
                canvas.regions.activate();
                
                setTimeout(() => {
                    if (typeof ui.controls?.initialize === "function") {
                        ui.controls.initialize({ control: "regions", tool: "polygon" });
                    }
                }, 100);
                
                const limitTxt = flags.tacticalBlocks ? ` You have a limit of ${flags.tacticalBlocks} contiguous squares.` : "";
                ui.notifications.info(`AoE Easy Resolve | Click points to draw a freehand shape.${limitTxt}`);
            });
      
            $html.find(".er-draw-rect-btn").off("click").on("click", async (ev) => {
                ev.preventDefault();
                prepCache();
                const castLevel = resolveCastRank(item, message);
                startTacticalStampMode(item, flags, castLevel);
            });

            // --- MULTI-TARGET RESOLUTION LISTENER ---
            $html.find(".er-resolve-targets-btn").off("click").on("click", async (ev) => {
                ev.preventDefault();
                console.log("AoE Easy Resolve | 'Resolve Targets' button clicked.");
                
                try {
                    const targets = Array.from(game.user.targets);
                    console.log(`AoE Easy Resolve | Found ${targets.length} highlighted targets.`);
                    
                    if (targets.length === 0) {
                        return ui.notifications.warn("AoE Easy Resolve | You must target tokens on the canvas first!");
                    }

                    let finalDC = flags.useOverride ? getSystemSaveDC(item, flags.dcType, flags.saveDC) : (item?.system?.defense?.save?.dc?.value || getSystemSaveDC(item, "spell"));
                    let finalType = flags.useOverride ? flags.saveType : (item?.system?.defense?.save?.statistic || null);

                    if (!finalDC) {
                        const dcMatch = $html.text().match(/DC\s*(\d+)/i);
                        if (dcMatch) finalDC = parseInt(dcMatch[1], 10);
                    }
                    if (!finalType) {
                        const cardText = $html.text().toLowerCase();
                        if (cardText.includes("fortitude")) finalType = "fortitude";
                        else if (cardText.includes("will")) finalType = "will";
                        else finalType = "reflex"; 
                    }

                    console.log("AoE Easy Resolve | Sending targets to generator...");
                    await generateTemplateCard(null, {
                        itemName: item?.name || "Targeted Effects", 
                        saveType: finalType, 
                        saveDC: finalDC, 
                        isBasicSave: flags.useOverride ? (flags.isBasicSave ?? true) : (item?.system?.defense?.save?.basic ?? true), 
                        originItem: item, 
                        hazardDamage: flags.hazardDamage || null,
                        hazardDuration: flags.hazardDuration || null,
                        originMessageId: message.id,
                        castLevel: resolveCastRank(item, message),
                        preselectedTargets: targets
                    });
                    
                } catch (err) {
                    console.error("AoE Easy Resolve | Fatal error resolving targets:", err);
                }
            });
        }
    }

    const templateButtons = $html.find('[data-pf2-action="createTemplate"], .inline-template, button[data-action="spellTemplate"], button[data-action="place-template"], button:contains("burst"), button:contains("cone"), button:contains("line"), button:contains("emanation")');
    templateButtons.on("click", (ev) => {
        const aoeFlags = getBaseAoEFlags(item);
        let fallbackName = item?.name || "AoE Effects";
        if (!item && message.flavor) fallbackName = message.flavor.replace(/<[^>]*>?/gm, '').trim();

        let finalDC = aoeFlags.useOverride 
            ? getSystemSaveDC(item, aoeFlags.dcType, aoeFlags.saveDC) 
            : (item?.system?.defense?.save?.dc?.value || getSystemSaveDC(item, "spell"));
        let finalType = aoeFlags.useOverride ? aoeFlags.saveType : (item?.system?.defense?.save?.statistic || null);

        if (!finalDC) {
            const dcMatch = $html.text().match(/DC\s*(\d+)/i);
            if (dcMatch) finalDC = parseInt(dcMatch[1], 10);
        }
        if (!finalType) {
            const cardText = $html.text().toLowerCase();
            if (cardText.includes("fortitude")) finalType = "fortitude";
            else if (cardText.includes("will")) finalType = "will";
            else finalType = "reflex"; 
        }
        window.aoeEasyResolveCache = { 
            item: item, 
            name: fallbackName, 
            dc: finalDC, 
            type: finalType, 
            hazardDuration: aoeFlags.hazardDuration || null, 
            originMessageId: message.id,
            castLevel: resolveCastRank(item, message)
        };
    });

 // --- HOVER TO HIGHLIGHT & CLICK TO PAN (Works on both AoE Cards and Receipts) ---
 $html.find('.target-row, .aer-receipt-row').each((i, el) => {
    const tokenId = el.dataset.tokenId;
    if (!tokenId) return;
    const $row = $(el);

    $row.on("mouseenter", (ev) => {
        const token = canvas.tokens?.get(tokenId);
        if (token && token.visible && !token.controlled) {
            token._onHoverIn(ev, { hoverOutOthers: true });
        }
    }).on("mouseleave", (ev) => {
        const token = canvas.tokens?.get(tokenId);
        if (token) token._onHoverOut(ev);
    });

    $row.find(".aer-target-identity, .aer-target-name, img").on("click", (ev) => {
        const token = canvas.tokens?.get(tokenId);
        if (token && token.visible) {
            canvas.animatePan({ x: token.center.x, y: token.center.y, duration: 250 });
        }
    });
});

if (message.getFlag(MODULE_ID, "isResolutionSummary")) {
    const undoData = message.getFlag(MODULE_ID, "undoData") || {};

    if (!game.user.isGM) {
        $html.find(".aer-undo-damage-btn").hide();
    } else {
        $html.find(".aer-undo-damage-btn").each((i, btn) => {
            const tokenId = btn.dataset.tokenId;
            if (undoData[tokenId]?.reverted) {
                $(btn).addClass("aer-reverted").prop("disabled", true).attr("data-tooltip", "Damage Reverted");
                $(btn).closest(".aer-receipt-main").find(".aer-receipt-text").css({ "text-decoration": "line-through", "opacity": "0.6" });
            }
        });

        $html.find(".aer-undo-damage-btn").off("click").on("click", async (event) => {
            event.preventDefault();
            if (!game.user.isGM) return;

            const $undoBtn = $(event.currentTarget);
            if ($undoBtn.prop("disabled")) return;

            const tokenId = event.currentTarget.dataset.tokenId;
            const freshMsg = game.messages.get(message.id);
            const entry = freshMsg?.getFlag(MODULE_ID, "undoData")?.[tokenId];
            if (!entry || entry.reverted) return;

            const token = canvas.tokens?.get(tokenId);
            const actor = token?.actor;
            if (!actor) return ui.notifications.warn("AoE Easy Resolve | Could not find token on the active scene to revert.");

            $undoBtn.prop("disabled", true);

            const hpUpdates = {};
            if ((entry.hpDelta || 0) !== 0) {
                const curHP = actor.system.attributes.hp?.value ?? 0;
                const maxHP = actor.system.attributes.hp?.max ?? curHP;
                hpUpdates["system.attributes.hp.value"] = Math.min(maxHP, Math.max(0, curHP - entry.hpDelta));
            }
            if ((entry.tempDelta || 0) !== 0) {
                const curTemp = actor.system.attributes.hp?.temp ?? 0;
                hpUpdates["system.attributes.hp.temp"] = Math.max(0, curTemp - entry.tempDelta);
            }

            try {
                if (Object.keys(hpUpdates).length > 0) await actor.update(hpUpdates);
                if (entry.movement && Number.isFinite(entry.movement.preX) && Number.isFinite(entry.movement.preY)) {
                    await token.document.update({ x: entry.movement.preX, y: entry.movement.preY });
                }
                await freshMsg.update({ [`flags.${MODULE_ID}.undoData.${tokenId}.reverted`]: true });
                ui.notifications.info(`AoE Easy Resolve | Reverted changes for ${token.name}.`);
            } catch (err) {
                $undoBtn.prop("disabled", false);
                console.error("AoE Easy Resolve | Failed to revert HP change:", err);
            }
        });
    }
    const summaryCasterId = message.getFlag(MODULE_ID, "casterUserId");
    if (!game.user.isGM && summaryCasterId !== game.user.id) {
        $html.find(".aer-gm-note-banner").hide();
    }
    const receiptData = message.getFlag(MODULE_ID, "receiptData") || {};

    $html.find(".aer-receipt-row").each((i, rowEl) => {
        const $row = $(rowEl);
        const tokenId = rowEl.dataset.tokenId;
        const record = receiptData[tokenId];
        const perms = getClientReceiptPermissions(tokenId, record);
        const $icon = $row.find(".aer-info-icon");

        if (shouldMaskEnemyName(tokenId, record)) {
            $row.find(".aer-target-name").text("Unknown Creature").attr("title", "Unknown Creature");
        }

        if (perms.maskRowText && record) {
            const $text = $row.find(".aer-receipt-text");
            if (record.mode === "immune") $text.html(`<span style="font-weight: bold; color: #888;">Immune</span>`);
            else if (record.mode === "heal") $text.html(`<span style="color: #4ade80; font-weight: bold;">Healed</span>`);
            else if (record.mode === "noDamage") $text.html(`<span style="font-weight: bold; color: #888;">Unaffected</span>`);
            else if (record.mode === "effectOnly") $text.html(`<span style="font-weight: bold; color: #888;">Effect Applied</span>`);
            else if ((record.hpDelta || 0) < 0 || (record.tempDelta || 0) < 0) $text.html(`<span style="font-weight: bold;">Damaged</span>`);
            else $text.html(`<span style="font-weight: bold; color: #888;">No Damage</span>`);
        }

        if (!perms.showIcon) {
            $icon.remove();
            return;
        }

        if (record) {
            const tooltipHtml = buildHoverTooltipHtml(record, perms.showFull, perms.canPopout);
            $icon.attr("data-tooltip", tooltipHtml).attr("data-tooltip-direction", "LEFT");

            if (perms.canPopout) {
                $icon.addClass("aer-audit-clickable").off("click").on("click", (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    AoEDamageAuditApp.show(message.id, tokenId);
                });
            }
        }
    });
    return;
}

const targetsFlag = message.getFlag(MODULE_ID, "targets");
if (!targetsFlag) return; 

const aoeData = message.flags[MODULE_ID] || {};
const isGM = game.user.isGM;

$html.find('[data-token-id]:not(button):not(a)').each((i, el) => {
    const $row = $(el);
    const tokenId = $row.attr('data-token-id');
    Hooks.callAll("aoeEasyResolve.renderRow", message, $row, tokenId);
});

    $html.find(".roll-save-btn").each((index, element) => {
        const btn = $(element);
        const tokenId = element.dataset.tokenId;
        const token = canvas.tokens?.get(tokenId);
        const targetData = aoeData.targets[tokenId];

        if (targetData && !targetData.hasRolled) {
            btn.addClass("aer-pulse-player");
        }

        if (!isGM) {
            if (!token || !token.actor?.isOwner) btn.replaceWith('<span style="color: #777; font-style: italic; padding: 4px;">Awaiting...</span>');
        }
    });
    const isCasterUser = message.isAuthor || (aoeData.casterUserId && aoeData.casterUserId === game.user.id);

    if (aoeData.hasMasteryToggle) {
        $html.find(".target-row").each((i, el) => {
            const tokenId = el.dataset.tokenId;
            const tData = aoeData.targets?.[tokenId];
            if (!tData || tData.isImmune || tData.isHealing) return;

            const currentType = tData.dmgTypeOverride || "void";
            const isVit = currentType === "vitality";
            const bg = isVit ? "rgba(241, 196, 15, 0.2)" : "rgba(155, 89, 182, 0.25)";
            const border = isVit ? "#f1c40f" : "#9b59b6";
            const label = isVit ? "Vit" : "Void";
            const icon = isVit ? "fa-sun" : "fa-skull";
            const canToggle = isGM || isCasterUser;

            const pill = $(`<button type="button" class="aer-mastery-toggle-btn" data-token-id="${tokenId}" title="Mastery of Life and Death: Click to toggle Void / Vitality" style="flex: 0 0 auto; width: auto; height: 22px; line-height: 20px; padding: 0 6px; margin-right: 4px; font-size: 0.75em; font-weight: bold; background: ${bg}; border: 1px solid ${border}; color: #fff; border-radius: 4px; cursor: ${canToggle ? "pointer" : "default"};"><i class="fas ${icon}"></i> ${label}</button>`);

            if (!canToggle || tData.hasApplied) pill.prop("disabled", true);
            $(el).find(".aer-target-identity").after(pill);
        });

        $html.find(".aer-mastery-toggle-btn").off("click").on("click", async (event) => {
            event.preventDefault();
            if (!isGM && !isCasterUser) return;
            const tokenId = event.currentTarget.dataset.tokenId;
            const freshMsg = game.messages.get(message.id);
            const current = freshMsg?.flags?.[MODULE_ID]?.targets?.[tokenId]?.dmgTypeOverride || "void";
            const nextType = current === "vitality" ? "void" : "vitality";

            window.aoeEasyResolveRoute("toggleMasteryType", {
                messageId: message.id,
                tokenId: tokenId,
                dmgType: nextType
            });
        });
    }

    if (!isGM) {
        $html.find(".apply-damage-btn").hide();
        $html.find(".roll-all-npcs-btn").hide();
        $html.find(".step-dos-btn").hide();
        $html.find(".edit-damage-btn").hide();
        $html.find(".remove-target-btn").hide();
        $html.find(".add-targets-btn").hide();
        $html.find(".rescan-area-btn").hide();
        $html.find(".aer-gm-review-banner").hide();
        $html.find(".toggle-applied-btn").css({ "pointer-events": "none", "cursor": "default" }).removeAttr("data-tooltip");
        if (!isCasterUser) {
            $html.find(".roll-damage-btn").hide();
            $html.find(".aer-gm-note-banner").hide();
        }

        $html.find(".target-row").each((i, rowEl) => {
            const $row = $(rowEl);
            const tokenId = rowEl.dataset.tokenId;
            const tData = aoeData.targets?.[tokenId];

            if (shouldMaskEnemyName(tokenId, tData)) {
                $row.find(".aer-target-name").text("Unknown Creature").attr("title", "Unknown Creature");
            }

            const saveVis = getEnemySaveVisibility(tokenId, tData);
            if (saveVis === "hideAll") {
                $row.find(".aer-save-roll-total").remove();
            } else if (saveVis === "hideBreakdown") {
                $row.find(".aer-save-roll-total").removeAttr("data-tooltip").removeAttr("data-tooltip-direction");
            }
        });
    }

    $html.find(".confirm-broadcast-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        if (!game.user.isGM) return;

        const freshMessage = game.messages.get(message.id);
        if (!freshMessage) return;

        await freshMessage.update({ [`flags.${MODULE_ID}.pendingReview`]: false });
        const updatedMessage = game.messages.get(message.id);
        const newHtmlContent = await renderAoEChatCard(updatedMessage.flags[MODULE_ID], game.user.isGM);
        await updatedMessage.update({ content: newHtmlContent, whisper: [] });
        ui.notifications.info("AoE Easy Resolve | Broadcasted resolution card to players.");
    });

    if (isGM || isCasterUser) {
        (async () => {
            let originItem = item;
            if (!originItem && aoeData.originMessageId) {
                const originMsg = game.messages.get(aoeData.originMessageId);
                if (originMsg) originItem = originMsg.item;
            }
            if (!originItem && aoeData.itemUuid) {
                originItem = await resolveOriginUuid(aoeData.itemUuid); 
            }
            
            const aoeFlags = getEffectiveAoEFlags(originItem, aoeData.variantId);
            const itemHasDamage = aoeData.hazardDamage || 
                                  (originItem?.system?.damage && Object.keys(originItem.system.damage).length > 0) || 
                                  (aoeFlags.useCustomDamage && aoeFlags.baseDamage);

            if (itemHasDamage && (aoeData.damageTotal === undefined || aoeData.damageTotal === null)) {
                $html.find(".roll-damage-btn").addClass("aer-pulse-gm");
            }

            let hasUnappliedTargets = false;
            for (const target of Object.values(aoeData.targets || {})) {
                if (!target.hasApplied && (target.hasRolled || target.isHealing || aoeData.noSave)) {
                    hasUnappliedTargets = true;
                    break;
                }
            }

            if (hasUnappliedTargets) {
                if (!itemHasDamage || (aoeData.damageTotal !== undefined && aoeData.damageTotal !== null)) {
                    $html.find(".apply-damage-btn").addClass("aer-pulse-apply");
                }
            }
        })();
    }

    $html.find(".roll-damage-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        const aoeData = message.flags[MODULE_ID];
        
        let originItem = null;
        if (aoeData.originMessageId) {
            const originMsg = game.messages.get(aoeData.originMessageId);
            if (originMsg) originItem = originMsg.item;
        }
        if (!originItem && aoeData.itemUuid) { 
            originItem = await resolveOriginUuid(aoeData.itemUuid); 
        }

        const aoeFlags = getEffectiveAoEFlags(originItem, aoeData.variantId);
        const hazardDamage = aoeData.hazardDamage; 
        
        const useCustomDamage = aoeFlags.useCustomDamage || !!hazardDamage;
        const baseDamage = aoeFlags.baseDamage || aoeFlags.customDamage;
        const customDamageFormula = hazardDamage || compileHeightenedDamage(originItem, baseDamage, aoeFlags.scaleDamage, aoeFlags.scaleMode, aoeData.castLevel);
        const customDamageType = aoeFlags.customDamageType;

        let dRoll = null;
        let rollFlags = null;

        if (useCustomDamage && customDamageFormula) {
            const pf2eDamageClass = CONFIG.Dice.rolls.find(r => r.name === "DamageRoll") || Roll;
            let safeFormula = customDamageFormula.replace(/\]\s*\+\s*/g, "], ");
            const rollData = originItem ? originItem.getRollData() : {};
            safeFormula = Roll.replaceFormulaData(safeFormula, rollData);
            let fullFormula = customDamageType ? `(${safeFormula})[${customDamageType}]` : safeFormula;

            const showDialogs = game.user.settings?.showDamageDialogs
                ?? game.user.flags?.[game.system.id]?.settings?.showDamageDialogs
                ?? game.user.flags?.pf2e?.settings?.showDamageDialogs
                ?? true;
            const shouldPrompt = event?.shiftKey ? !showDialogs : showDialogs;

            if (shouldPrompt) {
                const dialogTitle = `${originItem?.name || aoeData.itemName || "Custom"}: Damage Roll`;
                const esc = foundry.utils.escapeHTML ?? (t => String(t));
                const content = `
                    <div class="aer-custom-dmg-dialog" style="display: flex; flex-direction: column; gap: 8px;">
                        <div class="form-group">
                            <label style="font-weight: bold;">Damage Formula</label>
                            <input type="text" name="formula" value="${esc(fullFormula)}" style="width: 100%;" />
                        </div>
                        <div class="form-group">
                            <label style="font-weight: bold;">Modifier / Extra Dice</label>
                            <input type="text" name="bonus" value="" placeholder="e.g. +2, -1, or 1d6[fire]" style="width: 100%;" />
                        </div>
                        <p style="margin: 0; font-size: 0.8em; opacity: 0.75;">Hold Shift while clicking Roll Damage to skip this dialog.</p>
                    </div>
                `;

                let dialogResult = null;
                if (foundry.applications?.api?.DialogV2) {
                    dialogResult = await foundry.applications.api.DialogV2.wait({
                        window: { title: dialogTitle, icon: "fas fa-dice-d20" },
                        position: { width: 380 },
                        content,
                        rejectClose: false,
                        buttons: [
                            {
                                action: "roll",
                                label: "Roll",
                                icon: "fas fa-dice-d20",
                                default: true,
                                callback: (_ev, button) => ({
                                    formula: button.form?.elements?.formula?.value?.trim() || "",
                                    bonus: button.form?.elements?.bonus?.value?.trim() || ""
                                })
                            },
                            {
                                action: "cancel",
                                label: "Cancel",
                                icon: "fas fa-times",
                                callback: () => null
                            }
                        ]
                    });
                } else {
                    dialogResult = await new Promise((resolve) => {
                        let resolved = false;
                        new Dialog({
                            title: dialogTitle,
                            content: `<form>${content}</form>`,
                            buttons: {
                                roll: {
                                    icon: '<i class="fas fa-dice-d20"></i>',
                                    label: "Roll",
                                    callback: (dlgHtml) => {
                                        resolved = true;
                                        resolve({
                                            formula: dlgHtml.find('input[name="formula"]').val()?.trim() || "",
                                            bonus: dlgHtml.find('input[name="bonus"]').val()?.trim() || ""
                                        });
                                    }
                                },
                                cancel: {
                                    icon: '<i class="fas fa-times"></i>',
                                    label: "Cancel",
                                    callback: () => { resolved = true; resolve(null); }
                                }
                            },
                            default: "roll",
                            close: () => { if (!resolved) resolve(null); }
                        }, { width: 380 }).render(true);
                    });
                }

                if (!dialogResult || !dialogResult.formula) return;
                fullFormula = dialogResult.formula;

                if (dialogResult.bonus) {
                    const bonus = dialogResult.bonus.replace(/\]\s*\+\s*/g, "], ");
                    if (/\[[^\]]+\]/.test(bonus)) {
                        fullFormula = `${fullFormula}, ${bonus.replace(/^\+\s*/, "")}`;
                    } else {
                        const signed = /^[+-]/.test(bonus) ? bonus : `+ ${bonus}`;
                        const parts = fullFormula.split(",");
                        const firstMatch = parts[0].trim().match(/^([\s\S]+?)(\[[^\]]+\])$/);
                        if (firstMatch) {
                            parts[0] = `(${firstMatch[1].trim()} ${signed})${firstMatch[2]}`;
                            fullFormula = parts.join(", ");
                        } else {
                            fullFormula = `(${fullFormula}) ${signed}`;
                        }
                    }
                }
            }

            try {
                dRoll = new pf2eDamageClass(fullFormula, rollData);
                await dRoll.evaluate();
            } catch (e) {
                ui.notifications.error(`AoE Easy Resolve | Invalid custom damage formula: ${fullFormula}`);
                return;
            }
        } else if (originItem?.system?.damage && Object.keys(originItem.system.damage).length > 0) {
            window.aoeEasyResolveRollingDamage = true;
            window.aoeEasyResolveDamageRollData = null;

            let directRoll = null;
            let nativeDialogClosed = false;
            try {
                const castRank = parseInt(aoeData.castLevel, 10);
                const rollOptions = { event: event };
                if (castRank) rollOptions.spellLevel = castRank;

                if (typeof originItem.rollDamage === "function") {
                    let rollItem = originItem;
                    if (castRank && typeof originItem.loadVariant === "function" && originItem.rank !== castRank) {
                        rollItem = (await originItem.loadVariant({ castRank })) || originItem;
                    }
                    await rollItem.rollDamage(rollOptions);
                    nativeDialogClosed = true;
                } else {
                    const actions = originItem.actor?.system?.actions || [];
                    const matching = actions.filter(a => a.item?.id === originItem.id);

                    let targetAction = matching.find(a => ["area-fire", "auto-fire"].includes(a.type) && typeof a.damage === "function");
                    if (!targetAction) {
                        for (const a of matching) {
                            const alt = a.altUsages?.find(u => ["area-fire", "auto-fire"].includes(u.type) && typeof u.damage === "function");
                            if (alt) { targetAction = alt; break; }
                        }
                    }
                    if (!targetAction) targetAction = matching.find(a => typeof a.damage === "function");

                    if (targetAction) {
                        directRoll = await targetAction.damage({ event });
                    } else {
                        const dmg = originItem.system.damage;
                        const pf2eDamageClass = CONFIG.Dice.rolls.find(r => r.name === "DamageRoll") || Roll;
                        const rollData = originItem.getRollData ? originItem.getRollData() : {};

                        let rawFormula = null;
                        if (dmg.formula) {
                            const dmgType = dmg.type || (dmg.kind === "healing" ? "healing" : "");
                            rawFormula = (dmgType && !dmg.formula.includes("[")) ? `(${dmg.formula})[${dmgType}]` : dmg.formula;
                        } else if (dmg.dice && dmg.die) {
                            const mod = dmg.modifier ? ` + ${dmg.modifier}` : "";
                            const base = `${dmg.dice}${dmg.die}${mod}`;
                            rawFormula = dmg.damageType ? `(${base})[${dmg.damageType}]` : base;
                        }

                        if (rawFormula) {
                            const parsed = Roll.replaceFormulaData(rawFormula, rollData);
                            directRoll = await new pf2eDamageClass(parsed, rollData).evaluate();
                        }
                    }
                }

                await new Promise(resolve => setTimeout(resolve, 50));

                if (window.aoeEasyResolveDamageRollData && window.aoeEasyResolveDamageRollData.rolls?.length > 0) {
                    dRoll = window.aoeEasyResolveDamageRollData.rolls[0];
                    rollFlags = window.aoeEasyResolveDamageRollData.flags;
                } else if (directRoll && typeof directRoll.toJSON === "function") {
                    dRoll = directRoll;
                }
            } catch (err) {
                console.error("AoE Easy Resolve | Native damage roll failed:", err);
            } finally {
                window.aoeEasyResolveRollingDamage = false;
            }

            if (!dRoll) {
                if (!nativeDialogClosed) {
                    ui.notifications.error("AoE Easy Resolve | Could not roll or intercept damage for this item.");
                }
                return;
            }
        } else {
            ui.notifications.info("AoE Easy Resolve | This item has no damage configured.");
            return;
        }

        if (game.dice3d && dRoll) await game.dice3d.showForRoll(dRoll, game.user, true);

        const damageJSON = JSON.stringify(dRoll.toJSON());
        const damageTotal = dRoll.total;
        const damageFormula = dRoll.formula;

        let tooltipParts = [];
        if (dRoll.instances) {
            dRoll.instances.forEach(inst => {
                let type = inst.type ? inst.type.charAt(0).toUpperCase() + inst.type.slice(1) : "Untyped";
                let formula = inst.formula || inst.head?.expression || "";
                let diceRolls = [];
                inst.dice?.forEach(d => {
                    diceRolls.push(`[${d.results.map(r => r.result).join(",")}]`);
                });
                let diceStr = diceRolls.length > 0 ? ` (Rolls: ${diceRolls.join(", ")})` : "";
                tooltipParts.push(`<strong>${type}</strong>: ${formula}${diceStr}`);
            });
        } else if (dRoll.dice) {
            dRoll.dice.forEach(d => tooltipParts.push(`d${d.faces}: [${d.results.map(r => r.result).join(", ")}]`));
        }

        const sysRollFlags = rollFlags?.[game.system.id] || rollFlags?.pf2e || rollFlags?.sf2e;
        if (sysRollFlags?.modifiers) {
            const mods = sysRollFlags.modifiers.filter(m => m.enabled && !m.ignored);
            if (mods.length > 0) {
                tooltipParts.push(`<hr style="margin: 3px 0; border-color: #777;">`);
                mods.forEach(m => {
                    let sign = m.modifier >= 0 ? "+" : "";
                    tooltipParts.push(`<span style="color: #4ade80;">${m.label}</span>: ${sign}${m.modifier} ${m.type || ""}`);
                });
            }
        }
        
        const damageTooltip = tooltipParts.length > 0 ? tooltipParts.join("<br>") : damageFormula;

        let breakdownArr = [];
        if (dRoll.instances) {
            dRoll.instances.forEach(i => {
                const type = i.type || "untyped";
                const cleanType = type.charAt(0).toUpperCase() + type.slice(1);
                breakdownArr.push(`${i.total} ${cleanType}`);
            });
        }
        const damageBreakdown = breakdownArr.length > 0 ? breakdownArr.join(", ") : damageTotal;
        
        window.aoeEasyResolveRoute("updateDamageRoll", {
            messageId: message.id,
            damageJSON: damageJSON,
            damageTotal: damageTotal,
            damageBreakdown: damageBreakdown,
            damageFormula: damageFormula,
            damageTooltip: damageTooltip
        });
    });

    $html.find(".edit-damage-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        if (!game.user.isGM) return;

        const freshMessage = game.messages.get(message.id);
        const aoeData = freshMessage?.flags?.[MODULE_ID];
        if (!aoeData) return;

        const pf2eDamageClass = CONFIG.Dice.rolls.find(r => r.name === "DamageRoll") || Roll;
        const pf2eDamageTypes = CONFIG.PF2E?.damageTypes || {};
        const typeOptions = Object.entries(pf2eDamageTypes)
            .map(([key, name]) => ({ key, label: game.i18n.localize(name) }))
            .sort((a, b) => a.label.localeCompare(b.label));
        typeOptions.unshift({ key: "untyped", label: "Untyped" });

        // Extract current instances from the rolled damage
        let currentParts = [];
        if (aoeData.damageJSON) {
            try {
                const oldRoll = pf2eDamageClass.fromJSON(aoeData.damageJSON);
                if (oldRoll?.instances?.length > 0) {
                    for (const inst of oldRoll.instances) {
                        const isPersistent = !!(inst.persistent || inst.category === "persistent" || inst.options?.has?.("persistent") || inst.options?.includes?.("persistent"));
                        const flavor = inst.type || "untyped";
                        const amount = isPersistent ? (inst.head?.expression || inst.total || "0") : (inst.total ?? 0);
                        currentParts.push({ amount: `${amount}`, type: flavor, persistent: isPersistent });
                    }
                }
            } catch (e) {}
        }
        if (currentParts.length === 0) {
            currentParts.push({ amount: `${aoeData.damageTotal ?? 0}`, type: "untyped", persistent: false });
        }

        const buildRowHtml = (part = { amount: "0", type: "untyped", persistent: false }) => {
            const optionsHtml = typeOptions.map(o => `<option value="${o.key}" ${o.key === part.type ? "selected" : ""}>${o.label}</option>`).join("");
            return `
                <div class="aer-dmg-edit-row" style="display: flex; gap: 6px; align-items: center; margin-bottom: 6px;">
                    <input type="text" class="aer-dmg-amount" value="${part.amount}" placeholder="e.g. 15 or 1d6" style="flex: 0 0 80px; text-align: center;" />
                    <select class="aer-dmg-type" style="flex: 1;">${optionsHtml}</select>
                    <label style="display: flex; align-items: center; gap: 3px; font-size: 0.85em; white-space: nowrap; cursor: pointer;" title="Persistent Damage">
                        <input type="checkbox" class="aer-dmg-persist" ${part.persistent ? "checked" : ""} /> Persist
                    </label>
                    <a class="aer-dmg-del" style="color: var(--aer-danger); cursor: pointer; padding: 2px 4px;" title="Remove Row"><i class="fas fa-times"></i></a>
                </div>
            `;
        };

        const dialogContent = `
            <div class="aer-dmg-edit-container">
                <div style="display: flex; gap: 6px; font-size: 0.8em; font-weight: bold; color: #888; margin-bottom: 4px;">
                    <span style="flex: 0 0 80px; text-align: center;">Amount</span>
                    <span style="flex: 1;">Damage Type</span>
                    <span style="width: 75px;"></span>
                </div>
                <div class="aer-dmg-rows">
                    ${currentParts.map(p => buildRowHtml(p)).join("")}
                </div>
                <button type="button" class="aer-dmg-add-btn" style="width: 100%; margin-top: 6px; background: rgba(0,0,0,0.05); border: 1px dashed #7a7971;">
                    <i class="fas fa-plus"></i> Add Damage Type
                </button>
            </div>
        `;

        const bindDialogEvents = (rootEl) => {
            const rowsContainer = rootEl.querySelector(".aer-dmg-rows");
            const addBtn = rootEl.querySelector(".aer-dmg-add-btn");
            if (addBtn && rowsContainer) {
                addBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    rowsContainer.insertAdjacentHTML("beforeend", buildRowHtml({ amount: "0", type: "fire", persistent: false }));
                });
                rowsContainer.addEventListener("click", (ev) => {
                    const delBtn = ev.target.closest(".aer-dmg-del");
                    if (delBtn && rowsContainer.querySelectorAll(".aer-dmg-edit-row").length > 1) {
                        delBtn.closest(".aer-dmg-edit-row").remove();
                    }
                });
            }
        };

        const processEditedRows = async (rootEl) => {
            const rows = rootEl.querySelectorAll(".aer-dmg-edit-row");
            if (!rows.length) return;

            let formulaParts = [];
            let breakdownParts = [];

            rows.forEach(row => {
                const rawAmt = row.querySelector(".aer-dmg-amount")?.value?.trim() || "0";
                const dmgType = row.querySelector(".aer-dmg-type")?.value || "untyped";
                const isPersist = row.querySelector(".aer-dmg-persist")?.checked || false;

                if (!rawAmt) return;

                if (isPersist) {
                    formulaParts.push(`${rawAmt}[persistent,${dmgType}]`);
                } else {
                    formulaParts.push(`(${rawAmt})[${dmgType}]`);
                }
            });

            if (formulaParts.length === 0) return;

            try {
                const updatedRoll = await new pf2eDamageClass(formulaParts.join(", ")).evaluate();
                const newDamageJSON = JSON.stringify(updatedRoll.toJSON());
                const newTotal = updatedRoll.total;

                if (updatedRoll.instances) {
                    updatedRoll.instances.forEach(inst => {
                        const isP = inst.persistent || inst.category === "persistent" || inst.options?.has?.("persistent") || inst.options?.includes?.("persistent");
                        const type = inst.type || "untyped";
                        const cleanType = type.charAt(0).toUpperCase() + type.slice(1);
                        if (isP) {
                            const expr = inst.head?.expression || inst.total;
                            breakdownParts.push(`${expr} Persistent ${cleanType}`);
                        } else {
                            breakdownParts.push(`${inst.total} ${cleanType}`);
                        }
                    });
                }

                const newBreakdown = breakdownParts.length > 0 ? breakdownParts.join(", ") : `${newTotal}`;
                const baseTooltip = aoeData.damageTooltip || aoeData.damageFormula || "Damage Roll";
                const newTooltip = `${baseTooltip}<br><span style="color: #f1c40f;">Adjusted: ${newBreakdown}</span>`;

                window.aoeEasyResolveRoute("updateDamageRoll", {
                    messageId: message.id,
                    damageJSON: newDamageJSON,
                    damageTotal: newTotal,
                    damageBreakdown: newBreakdown,
                    damageFormula: updatedRoll.formula,
                    damageTooltip: newTooltip
                });
            } catch (err) {
                console.error("AoE Easy Resolve | Failed to evaluate edited damage roll:", err);
                ui.notifications.error("AoE Easy Resolve | Invalid damage value or formula entered.");
            }
        };

        if (foundry.applications?.api?.DialogV2) {
            foundry.applications.api.DialogV2.prompt({
                window: { title: "Edit Rolled Damage", icon: "fas fa-pencil-alt" },
                position: { width: 420 },
                content: dialogContent,
                render: (event, dialog) => bindDialogEvents(dialog.element),
                ok: {
                    label: "Update",
                    icon: "fas fa-check",
                    callback: (ev, button) => processEditedRows(button.form)
                },
                rejectClose: false
            });
        } else {
            new Dialog({
                title: "Edit Rolled Damage",
                content: `<form>${dialogContent}</form>`,
                render: (html) => bindDialogEvents(html[0]),
                buttons: {
                    ok: {
                        icon: '<i class="fas fa-check"></i>',
                        label: "Update",
                        callback: (html) => processEditedRows(html[0])
                    },
                    cancel: {
                        icon: '<i class="fas fa-times"></i>',
                        label: "Cancel"
                    }
                },
                default: "ok"
            }, { width: 420 }).render(true);
        }
    });

   // --- TOGGLE APPLIED STATE ON TARGET (GM ONLY) ---
   $html.find(".toggle-applied-btn").off("click").on("click", async (event) => {
    event.preventDefault();
    if (!game.user.isGM) return;

    const tokenId = event.currentTarget.dataset.tokenId;
    const freshMessage = game.messages.get(message.id);
    const currentApplied = freshMessage?.flags?.[MODULE_ID]?.targets?.[tokenId]?.hasApplied || false;

    await freshMessage.update({ [`flags.${MODULE_ID}.targets.${tokenId}.hasApplied`]: !currentApplied });

    const updatedMessage = game.messages.get(message.id);
    const newHtmlContent = await renderAoEChatCard(updatedMessage.flags[MODULE_ID], game.user.isGM);
    await updatedMessage.update({ content: newHtmlContent });
});

// --- REMOVE TARGET FROM CARD (GM ONLY) ---
$html.find(".remove-target-btn").off("click").on("click", async (event) => {
    event.preventDefault();
    if (!game.user.isGM) return;

    const tokenId = event.currentTarget.dataset.tokenId;
    const freshMessage = game.messages.get(message.id);
    if (!freshMessage) return;

    await freshMessage.update({ [`flags.${MODULE_ID}.targets.-=${tokenId}`]: null });

    const updatedMessage = game.messages.get(message.id);
    const newHtmlContent = await renderAoEChatCard(updatedMessage.flags[MODULE_ID], game.user.isGM);
    await updatedMessage.update({ content: newHtmlContent });
});

// --- RE-SCAN AREA ON CANVAS (GM ONLY) ---
$html.find(".rescan-area-btn").off("click").on("click", async (event) => {
    event.preventDefault();
    if (!game.user.isGM) return;

    const freshMessage = game.messages.get(message.id);
    const aoeData = freshMessage?.flags?.[MODULE_ID];
    if (!aoeData || !aoeData.templateId) return;

    const regionDoc = canvas.scene.regions?.get(aoeData.templateId);
    if (!regionDoc) {
        return ui.notifications.warn("AoE Easy Resolve | That Region is no longer on the canvas.");
    }

    let originItem = null;
    if (aoeData.originMessageId) {
        const originMsg = game.messages.get(aoeData.originMessageId);
        if (originMsg) originItem = originMsg.item;
    }
    if (!originItem && aoeData.itemUuid) {
        originItem = await resolveOriginUuid(aoeData.itemUuid); 
    }

    const scannedTokens = getTokensInRegion(regionDoc, originItem, null, aoeData.variantId);
    if (scannedTokens.length === 0) {
        return ui.notifications.warn("AoE Easy Resolve | No valid tokens found inside the Region.");
    }

    const itemTraits = originItem?.system?.traits?.value || [];
    const isVitality = itemTraits.includes("vitality") || itemTraits.includes("positive");
    const isVoid = itemTraits.includes("void") || itemTraits.includes("negative");
    const isHealingTrait = itemTraits.includes("healing");

    const vFlags = getEffectiveAoEFlags(originItem, aoeData.variantId);
    const enemyBaseEffect = vFlags.enemyBaseEffect || "standard";
    const allyBaseEffect = vFlags.allyBaseEffect || "standard";
    const casterAlliance = originItem?.actor?.alliance || "party";

    const oldTargets = aoeData.targets || {};
    let newTargets = {};

    for (const tDoc of scannedTokens) {
        if (oldTargets[tDoc.id]) {
            newTargets[tDoc.id] = foundry.utils.deepClone(oldTargets[tDoc.id]);
            continue;
        }

        const lifeState = getActorLifeState(tDoc.actor);
        const negativeHealing = lifeState.isVoidHealing;
        let effectType = "standard";
        let dmgTypeOverride = null;

        if (aoeData.hasMasteryToggle) {
            if (lifeState.isConstruct) effectType = "none";
            else dmgTypeOverride = negativeHealing ? "vitality" : "void";
        } else if (isHealingTrait) {
            if (isVitality) effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "damage" : "heal");
            else if (isVoid) effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "heal" : "damage");
            else effectType = lifeState.isLiving ? "heal" : "none";
        } else {
            if (isVitality) effectType = negativeHealing ? "damage" : "none";
            else if (isVoid) effectType = lifeState.isLiving ? "damage" : "none";
        }

        if (effectType === "standard" && aoeData.hazardDamage && aoeData.hazardDamage.includes("healing")) {
            effectType = lifeState.isLiving ? "heal" : "none";
        }

        const targetAlliance = tDoc.actor?.alliance;
        const isAlly = targetAlliance === casterAlliance;
        const forcedEffect = isAlly ? allyBaseEffect : enemyBaseEffect;

        if (forcedEffect === "heal") effectType = "heal";
        if (forcedEffect === "immune") effectType = "none";

        newTargets[tDoc.id] = {
            id: tDoc.id,
            name: tDoc.name,
            img: tDoc.texture?.src || "icons/svg/mystery-man.svg",
            isParty: isFriendlyOrOwnedToken(tDoc),
            hasRolled: false,
            rollTotal: null,
            degreeOfSuccess: null,
            isHealing: effectType === "heal",
            isImmune: effectType === "none",
            hasApplied: false,
            ...(dmgTypeOverride ? { dmgTypeOverride } : {})
        };
    }

    let payload = {
        targets: newTargets,
        originItem: originItem,
        itemName: aoeData.itemName,
        saveType: aoeData.saveType,
        saveDC: aoeData.saveDC,
        noSave: aoeData.noSave,
        hazardDamage: aoeData.hazardDamage,
        caster: originItem?.actor
    };
    payload = await game.modules.get(MODULE_ID).api.runInterceptors("preRenderCard", payload) || payload;

    let flagUpdates = {};
    for (const oldId of Object.keys(oldTargets)) {
        if (!payload.targets[oldId]) {
            flagUpdates[`flags.${MODULE_ID}.targets.-=${oldId}`] = null;
        }
    }
    for (const [newId, tData] of Object.entries(payload.targets)) {
        flagUpdates[`flags.${MODULE_ID}.targets.${newId}`] = tData;
    }

    await freshMessage.update(flagUpdates);

    const updatedMessage = game.messages.get(message.id);
    const newHtmlContent = await renderAoEChatCard(updatedMessage.flags[MODULE_ID], game.user.isGM);
    await updatedMessage.update({ content: newHtmlContent });
    ui.notifications.info(`AoE Easy Resolve | Re-scanned Region (${Object.keys(payload.targets).length} targets).`);
});

// --- ADD SELECTED TOKENS TO CARD (GM ONLY) ---
$html.find(".add-targets-btn").off("click").on("click", async (event) => {
    event.preventDefault();
    if (!game.user.isGM) return;

    const controlled = canvas.tokens?.controlled || [];
    if (controlled.length === 0) {
        return ui.notifications.warn("AoE Easy Resolve | Select one or more tokens on the canvas first!");
    }

    const freshMessage = game.messages.get(message.id);
    const aoeData = freshMessage?.flags?.[MODULE_ID];
    if (!aoeData) return;

    let originItem = null;
    if (aoeData.originMessageId) {
        const originMsg = game.messages.get(aoeData.originMessageId);
        if (originMsg) originItem = originMsg.item;
    }
    if (!originItem && aoeData.itemUuid) {
        originItem = await resolveOriginUuid(aoeData.itemUuid); 
    }

    const itemTraits = originItem?.system?.traits?.value || [];
    const isVitality = itemTraits.includes("vitality") || itemTraits.includes("positive");
    const isVoid = itemTraits.includes("void") || itemTraits.includes("negative");
    const isHealingTrait = itemTraits.includes("healing");

    const vFlags = getEffectiveAoEFlags(originItem, aoeData.variantId);
    const enemyBaseEffect = vFlags.enemyBaseEffect || "standard";
    const allyBaseEffect = vFlags.allyBaseEffect || "standard";
    const casterAlliance = originItem?.actor?.alliance || "party";

    let mergedTargets = foundry.utils.deepClone(aoeData.targets || {});
    let addedCount = 0;

    for (const token of controlled) {
        const tDoc = token.document || token;
        if (mergedTargets[tDoc.id]) continue; // Skip if already on the card

        const lifeState = getActorLifeState(tDoc.actor);
        const negativeHealing = lifeState.isVoidHealing;
        let effectType = "standard";
        let dmgTypeOverride = null;

        if (aoeData.hasMasteryToggle) {
            if (lifeState.isConstruct) effectType = "none";
            else dmgTypeOverride = negativeHealing ? "vitality" : "void";
        } else if (isHealingTrait) {
            if (isVitality) effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "damage" : "heal");
            else if (isVoid) effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "heal" : "damage");
            else effectType = lifeState.isLiving ? "heal" : "none";
        } else {
            if (isVitality) effectType = negativeHealing ? "damage" : "none";
            else if (isVoid) effectType = lifeState.isLiving ? "damage" : "none";
        }

        if (effectType === "standard" && aoeData.hazardDamage && aoeData.hazardDamage.includes("healing")) {
            effectType = lifeState.isLiving ? "heal" : "none";
        }

        const targetAlliance = tDoc.actor?.alliance;
        const isAlly = targetAlliance === casterAlliance;
        const forcedEffect = isAlly ? allyBaseEffect : enemyBaseEffect;

        if (forcedEffect === "heal") effectType = "heal";
        if (forcedEffect === "immune") effectType = "none";

        mergedTargets[tDoc.id] = {
            id: tDoc.id,
            name: tDoc.name,
            img: tDoc.texture?.src || "icons/svg/mystery-man.svg",
            isParty: isFriendlyOrOwnedToken(tDoc),
            hasRolled: false,
            rollTotal: null,
            degreeOfSuccess: null,
            isHealing: effectType === "heal",
            isImmune: effectType === "none",
            hasApplied: false,
            ...(dmgTypeOverride ? { dmgTypeOverride } : {})
        };
        addedCount++;
    }

    if (addedCount === 0) {
        return ui.notifications.info("AoE Easy Resolve | Selected tokens are already on this card.");
    }

    let payload = {
        targets: mergedTargets,
        originItem: originItem,
        itemName: aoeData.itemName,
        saveType: aoeData.saveType,
        saveDC: aoeData.saveDC,
        hazardDamage: aoeData.hazardDamage,
        caster: originItem?.actor
    };
    payload = await game.modules.get(MODULE_ID).api.runInterceptors("preRenderCard", payload) || payload;

    await freshMessage.update({ [`flags.${MODULE_ID}.targets`]: payload.targets });

    const updatedMessage = game.messages.get(message.id);
    const newHtmlContent = await renderAoEChatCard(updatedMessage.flags[MODULE_ID], game.user.isGM);
    await updatedMessage.update({ content: newHtmlContent });
    ui.notifications.info(`AoE Easy Resolve | Added ${addedCount} token(s) to the card.`);
});
    $html.find(".roll-all-npcs-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        const aoeData = message.flags[MODULE_ID];
        if (!aoeData || !aoeData.targets) return;

        const saveType = aoeData.saveType || "reflex";
        const saveDC = aoeData.saveDC;
        
        let originItem = null;
        if (aoeData.originMessageId) {
            const originMsg = game.messages.get(aoeData.originMessageId);
            if (originMsg) originItem = originMsg.item;
        }
        if (!originItem && aoeData.itemUuid) { 
            originItem = await resolveOriginUuid(aoeData.itemUuid); 
        }
        
        const hasDamage = aoeData.hazardDamage || (originItem?.system?.damage && Object.keys(originItem.system.damage).length > 0);
        const extraRollOptions = [];
        
        const isAreaEffect = !!(aoeData.templateId || getEffectiveAoEFlags(originItem, aoeData.variantId)?.isAreaDamage);
        if (saveType === "reflex") {
            if (isAreaEffect) extraRollOptions.push("area-effect");
            if (hasDamage) extraRollOptions.push("damaging-effect");
        }

        const npcsToRoll = [];
        for (const [tokenId, targetData] of Object.entries(aoeData.targets)) {
            if (targetData.hasRolled || targetData.isHealing || targetData.isImmune) continue;
            const token = canvas.tokens.get(tokenId);
            if (token && token.actor && !token.actor.hasPlayerOwner) npcsToRoll.push({ tokenId, token });
        }
        
        if (npcsToRoll.length === 0) { 
            ui.notifications.info("AoE Easy Resolve | No NPCs left to roll for."); 
            return; 
        }
        
        const pf2eOriginItem = originItem?.documentName === "Item" ? originItem : null;
        const updateData = {};
        for (const {tokenId, token} of npcsToRoll) {
            const rollOptions = { event: event, createMessage: false, skipDialog: true };
            if (saveDC) rollOptions.dc = { value: saveDC };
            if (pf2eOriginItem) {
                rollOptions.item = pf2eOriginItem;
                if (pf2eOriginItem.actor) rollOptions.origin = pf2eOriginItem.actor;
            }
            if (extraRollOptions.length > 0) rollOptions.extraRollOptions = extraRollOptions;
            
            const rollResult = await token.actor.saves[saveType].roll(rollOptions);
            if (!rollResult) continue;
            if (game.dice3d) game.dice3d.showForRoll(rollResult, game.user, true);
            
            let d20 = 10;
            const d20Term = rollResult.terms?.find(t => t.faces === 20);
            if (d20Term) d20 = d20Term.results?.[0]?.result ?? d20Term.total ?? 10;
            else if (rollResult.dice?.[0]) d20 = rollResult.dice[0].results?.[0]?.result ?? rollResult.dice[0].total ?? 10;

            const modifier = rollResult.total - d20;
            const rollTooltip = buildRollTooltip(token.actor, saveType, rollResult, d20, modifier);

            const rawDosValue = getUnadjustedDos(rollResult.total, saveDC, d20);
            const finalDosValue = rollResult.degreeOfSuccess ?? rollResult.options?.degreeOfSuccess;

            const dosMap = { 0: "criticalFailure", 1: "failure", 2: "success", 3: "criticalSuccess" };
            let dos = finalDosValue !== undefined ? dosMap[finalDosValue] : "success";
            let unadjustedDos = rawDosValue !== undefined ? dosMap[rawDosValue] : dos;
            
            updateData[`flags.${MODULE_ID}.targets.${tokenId}`] = {
                hasRolled: true, rollTotal: rollResult.total, rollFormula: rollResult.formula,
                rollTooltip: rollTooltip, degreeOfSuccess: dos, unadjustedDegreeOfSuccess: unadjustedDos
            };
        }
        
        if (Object.keys(updateData).length > 0) {
            await message.update(updateData);
            const freshMessage = game.messages.get(message.id);
            const newHtmlContent = await renderAoEChatCard(freshMessage.flags[MODULE_ID], game.user.isGM);
            await freshMessage.update({ content: newHtmlContent });
        }
    });

    $html.find(".roll-save-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        const tokenId = event.currentTarget.dataset.tokenId;
        const token = canvas.tokens.get(tokenId);
        if (!token || !token.actor) return;

        const aoeData = message.flags[MODULE_ID] || {};
        const saveType = aoeData.saveType || "reflex";
        const saveDC = aoeData.saveDC;

        let originItem = null;
        if (aoeData.originMessageId) {
            const originMsg = game.messages.get(aoeData.originMessageId);
            if (originMsg) originItem = originMsg.item;
        }
        if (!originItem && aoeData.itemUuid) { 
            originItem = await resolveOriginUuid(aoeData.itemUuid); 
        }
        
        const hasDamage = aoeData.hazardDamage || (originItem?.system?.damage && Object.keys(originItem.system.damage).length > 0);

        const pf2eOriginItem = originItem?.documentName === "Item" ? originItem : null;
        const rollOptions = { event: event, createMessage: false, extraRollOptions: [] };
        if (saveDC) rollOptions.dc = { value: saveDC };
        if (pf2eOriginItem) {
            rollOptions.item = pf2eOriginItem;
            if (pf2eOriginItem.actor) rollOptions.origin = pf2eOriginItem.actor;
        }
        const isAreaEffect = !!(aoeData.templateId || getEffectiveAoEFlags(originItem, aoeData.variantId)?.isAreaDamage);
      if (saveType === "reflex") {
          if (isAreaEffect) rollOptions.extraRollOptions.push("area-effect");
          if (hasDamage) rollOptions.extraRollOptions.push("damaging-effect");
      }
        
        const rollResult = await token.actor.saves[saveType].roll(rollOptions);
        if (!rollResult) return;
    
        if (game.dice3d) await game.dice3d.showForRoll(rollResult, game.user, true);

        let d20 = 10;
        const d20Term = rollResult.terms?.find(t => t.faces === 20);
        if (d20Term) d20 = d20Term.results?.[0]?.result ?? d20Term.total ?? 10;
        else if (rollResult.dice?.[0]) d20 = rollResult.dice[0].results?.[0]?.result ?? rollResult.dice[0].total ?? 10;

        const modifier = rollResult.total - d20;
        const rollTooltip = buildRollTooltip(token.actor, saveType, rollResult, d20, modifier);

        const rawDosValue = getUnadjustedDos(rollResult.total, saveDC, d20);
        const finalDosValue = rollResult.degreeOfSuccess ?? rollResult.options?.degreeOfSuccess;

        const dosMap = { 0: "criticalFailure", 1: "failure", 2: "success", 3: "criticalSuccess" };
        let dos = finalDosValue !== undefined ? dosMap[finalDosValue] : "success";
        let unadjustedDos = rawDosValue !== undefined ? dosMap[rawDosValue] : dos;
    
        window.aoeEasyResolveRoute("updateSaveRoll", {
            messageId: message.id,
            tokenId: tokenId,
            rollTotal: rollResult.total,
            rollFormula: rollResult.formula,
            rollTooltip: rollTooltip,
            dos: dos,
            unadjustedDos: unadjustedDos,
            hasUsedHeroPoint: false,
            hasCover: false
        });
    });

    $html.find(".hero-point-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        const tokenId = event.currentTarget.dataset.tokenId;
        const token = canvas.tokens.get(tokenId);
        
        if (!token || !token.actor || !token.actor.isOwner) return;

        const hpPath = token.actor.system.resources?.heroPoints;
        if (!hpPath || hpPath.value < 1) {
            return ui.notifications.warn(`AoE Easy Resolve | ${token.name} does not have any Hero Points left to spend!`);
        }

        await token.actor.update({ "system.resources.heroPoints.value": hpPath.value - 1 });
        ChatMessage.create({
            speaker: ChatMessage.getSpeaker({ actor: token.actor }),
            flavor: `<strong>Heroic Reroll!</strong>`,
            content: `${token.name} taps into their heroic resolve and spends a Hero Point to reroll their save.`
        });

        const aoeData = message.flags[MODULE_ID] || {};
        const saveType = aoeData.saveType || "reflex";
        const saveDC = aoeData.saveDC;

        let originItem = null;
        if (aoeData.originMessageId) {
            const originMsg = game.messages.get(aoeData.originMessageId);
            if (originMsg) originItem = originMsg.item;
        }
        if (!originItem && aoeData.itemUuid) { 
            originItem = await resolveOriginUuid(aoeData.itemUuid); 
        }
        
        const hasDamage = aoeData.hazardDamage || (originItem?.system?.damage && Object.keys(originItem.system.damage).length > 0);

        const pf2eOriginItem = originItem?.documentName === "Item" ? originItem : null;
        const rollOptions = { event: event, createMessage: false };
        if (saveDC) rollOptions.dc = { value: saveDC };
        if (pf2eOriginItem) {
            rollOptions.item = pf2eOriginItem;
            if (pf2eOriginItem.actor) rollOptions.origin = pf2eOriginItem.actor;
        }
        
        const isAreaEffect = !!(aoeData.templateId || getEffectiveAoEFlags(originItem, aoeData.variantId)?.isAreaDamage);
      let extraTraits = ["fortune"];
      if (saveType === "reflex") {
          if (isAreaEffect) extraTraits.push("area-effect");
          if (hasDamage) extraTraits.push("damaging-effect");
      }
        rollOptions.extraRollOptions = extraTraits;
        
        const rollResult = await token.actor.saves[saveType].roll(rollOptions);
        if (!rollResult) return;
    
        if (game.dice3d) await game.dice3d.showForRoll(rollResult, game.user, true);

        let d20 = 10;
        const d20Term = rollResult.terms?.find(t => t.faces === 20);
        if (d20Term) d20 = d20Term.results?.[0]?.result ?? d20Term.total ?? 10;
        else if (rollResult.dice?.[0]) d20 = rollResult.dice[0].results?.[0]?.result ?? rollResult.dice[0].total ?? 10;

        const modifier = rollResult.total - d20;
        const rollTooltip = buildRollTooltip(token.actor, saveType, rollResult, d20, modifier);

        const rawDosValue = getUnadjustedDos(rollResult.total, saveDC, d20);
        const finalDosValue = rollResult.degreeOfSuccess ?? rollResult.options?.degreeOfSuccess;

        const dosMap = { 0: "criticalFailure", 1: "failure", 2: "success", 3: "criticalSuccess" };
        let dos = finalDosValue !== undefined ? dosMap[finalDosValue] : "success";
        let unadjustedDos = rawDosValue !== undefined ? dosMap[rawDosValue] : dos;
    
        if (game.user.isGM) {
            let updatePayload = { 
                hasRolled: true, rollTotal: rollResult.total, rollFormula: rollResult.formula, 
                rollTooltip: rollTooltip, degreeOfSuccess: dos, unadjustedDegreeOfSuccess: unadjustedDos, 
                hasUsedHeroPoint: true 
            };
            
            const updateKey = `flags.${MODULE_ID}.targets.${tokenId}`;
            await message.update({ [updateKey]: updatePayload });

            const freshMessage = game.messages.get(message.id);
            const newHtmlContent = await renderAoEChatCard(freshMessage.flags[MODULE_ID], game.user.isGM);
            await freshMessage.update({ content: newHtmlContent });
        } else {
            window.aoeEasyResolveRoute("updateSaveRoll", {
                messageId: message.id,
                tokenId: tokenId,
                rollTotal: rollResult.total,
                rollFormula: rollResult.formula,
                rollTooltip: rollTooltip,
                dos: dos,
                unadjustedDos: unadjustedDos,
                hasUsedHeroPoint: true,
                hasCover: false
            });
        }
    });

    // --- RETROACTIVE COVER INJECTION & HERO POINT VISIBILITY ---
    if (aoeData.saveType === "reflex") {
        $html.find(".hero-point-btn").each((idx, el) => {
            const tokenId = el.dataset.tokenId;
            const token = canvas.tokens?.get(tokenId);
            const targetData = aoeData.targets[tokenId];
            const canToggleCover = isGM || !!token?.actor?.isOwner;

            if (canToggleCover && targetData && targetData.hasRolled) {
                const coverActive = targetData.hasCover ? "aer-cover-active" : "";
                const coverHtml = `<button type="button" class="aer-cover-btn ${coverActive}" data-token-id="${tokenId}" title="Toggle Take Cover (+2)"><i class="fas fa-shield-alt"></i></button>`;

                if ($(el).siblings(".aer-cover-btn").length === 0) {
                    $(el).after(coverHtml);
                }
            }
        });
    }

    $html.find(".hero-point-btn").each((idx, el) => {
        const tokenId = el.dataset.tokenId;
        const token = canvas.tokens?.get(tokenId);
        const canUseHeroPoint = !!(token?.actor?.isOwner && token.actor.system?.resources?.heroPoints);

        if (!canUseHeroPoint) {
            const $actionBar = $(el).parent();
            $(el).remove();
            if ($actionBar.children().length === 0) $actionBar.remove();
        }
    });

    $html.find(".aer-cover-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        const tokenId = event.currentTarget.dataset.tokenId;
        const token = canvas.tokens.get(tokenId);

        if (!game.user.isGM && (!token || !token.actor?.isOwner)) return;

        const freshMessage = game.messages.get(message.id);
        const aoeData = freshMessage.flags[MODULE_ID];
        const targetData = aoeData.targets[tokenId];

        if (!targetData || !targetData.hasRolled) return;

        const isApplyingCover = !targetData.hasCover;
        const modifier = isApplyingCover ? 2 : -2;
        const newTotal = targetData.rollTotal + modifier;

        const match = targetData.rollTooltip.match(/d20:\s*(\d+)/);
        const d20 = match ? parseInt(match[1], 10) : 10;

        const rawDosValue = getUnadjustedDos(newTotal, aoeData.saveDC, d20);
        const dosOrder = ["criticalFailure", "failure", "success", "criticalSuccess"];
        const prevShift = dosOrder.indexOf(targetData.degreeOfSuccess) - dosOrder.indexOf(targetData.unadjustedDegreeOfSuccess || targetData.degreeOfSuccess);
        const newUnadjustedDos = dosOrder[rawDosValue] || "success";
        const shiftedIndex = Math.min(3, Math.max(0, (rawDosValue ?? 2) + prevShift));
        const newDos = dosOrder[shiftedIndex] || newUnadjustedDos;

        let newTooltip = targetData.rollTooltip;
        if (isApplyingCover) newTooltip += ", Take Cover (+2)";
        else newTooltip = newTooltip.replace(", Take Cover (+2)", "");

        if (game.user.isGM) {
            await freshMessage.update({ 
                [`flags.${MODULE_ID}.targets.${tokenId}.hasCover`]: isApplyingCover,
                [`flags.${MODULE_ID}.targets.${tokenId}.rollTotal`]: newTotal,
                [`flags.${MODULE_ID}.targets.${tokenId}.degreeOfSuccess`]: newDos,
                [`flags.${MODULE_ID}.targets.${tokenId}.unadjustedDegreeOfSuccess`]: newUnadjustedDos,
                [`flags.${MODULE_ID}.targets.${tokenId}.rollTooltip`]: newTooltip
            });

            const updatedMessage = game.messages.get(message.id);
            const newHtmlContent = await renderAoEChatCard(updatedMessage.flags[MODULE_ID], game.user.isGM);
            await updatedMessage.update({ content: newHtmlContent });
        } else {
            window.aoeEasyResolveRoute("updateSaveRoll", {
                messageId: message.id, 
                tokenId: tokenId, 
                rollTotal: newTotal, 
                rollFormula: targetData.rollFormula, 
                rollTooltip: newTooltip, 
                dos: newDos, 
                unadjustedDos: newUnadjustedDos, 
                hasUsedHeroPoint: targetData.hasUsedHeroPoint, 
                hasCover: isApplyingCover 
            });
        }
    });

    $html.find(".step-dos-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        if (!game.user.isGM) return; 

        const tokenId = event.currentTarget.dataset.tokenId;
        const direction = event.currentTarget.dataset.direction;
        
        const freshMessage = game.messages.get(message.id);
        const aoeData = freshMessage.flags[MODULE_ID];
        const targetData = aoeData.targets[tokenId];
        
        if (!targetData || !targetData.hasRolled) return;

        const dosOrder = ["criticalFailure", "failure", "success", "criticalSuccess"];
        let currentIndex = dosOrder.indexOf(targetData.degreeOfSuccess);
        if (currentIndex === -1) currentIndex = 1; 

        if (direction === "up" && currentIndex < 3) currentIndex++;
        else if (direction === "down" && currentIndex > 0) currentIndex--;
        else return; 

        const newDos = dosOrder[currentIndex];

        window.aoeEasyResolveRoute("updateSaveRoll", {
            messageId: message.id,
            tokenId: tokenId,
            rollTotal: targetData.rollTotal,
            rollFormula: targetData.rollFormula,
            rollTooltip: targetData.rollTooltip,
            dos: newDos,
            unadjustedDos: targetData.unadjustedDegreeOfSuccess,
            hasUsedHeroPoint: targetData.hasUsedHeroPoint,
            hasCover: targetData.hasCover
        });
    });

    $html.find(".apply-damage-btn").off("click").on("click", async (event) => {
        event.preventDefault();
        
        const $btn = $(event.currentTarget);
        if ($btn.prop("disabled")) return;
        $btn.prop("disabled", true).html('<i class="fas fa-spinner fa-spin"></i> Processing...');

        const freshMessage = game.messages.get(message.id);
        const aoeData = freshMessage.flags[MODULE_ID];
        
        if (!aoeData || !aoeData.targets) {
            $btn.prop("disabled", false).html('<i class="fas fa-heart-broken"></i> Apply Damage & Effects');
            return;
        }

        const pf2eDamageClass = CONFIG.Dice.rolls.find(r => r.name === "DamageRoll") || Roll;
        let pf2eDamageRoll = null;
        if (aoeData.damageJSON) {
            try { 
                pf2eDamageRoll = pf2eDamageClass.fromJSON(aoeData.damageJSON); 
            } catch (e) { 
                console.error("AoE Easy Resolve | Failed to parse DamageRoll JSON.", e); 
            }
        }

        let originItem = null;
        if (aoeData.originMessageId) {
            const originMsg = game.messages.get(aoeData.originMessageId);
            if (originMsg) originItem = originMsg.item;
        }
        if (!originItem && aoeData.itemUuid) { 
            originItem = await resolveOriginUuid(aoeData.itemUuid); 
        }

        const aoeFlags = getEffectiveAoEFlags(originItem, aoeData.variantId);
        const itemMultipliers = aoeFlags.multipliers || {};
        const itemPersistentMultipliers = aoeFlags.persistentMultipliers || {};
        const activeRegionDoc = aoeData.templateId ? canvas.scene?.regions?.get(aoeData.templateId) || null : null;
        let processedCount = 0;

        const itemHasDamage = (originItem?.system?.damage && Object.keys(originItem.system.damage).length > 0) || 
                              (aoeFlags.useCustomDamage && aoeFlags.baseDamage) || 
                              aoeData.hazardDamage;
        
        if (itemHasDamage && (aoeData.damageTotal === undefined || aoeData.damageTotal === null)) {
            $btn.prop("disabled", false).html('<i class="fas fa-heart-broken"></i> Apply Damage & Effects');
            return ui.notifications.warn("AoE Easy Resolve | You must roll damage before applying effects!");
        }

        let msgUpdates = {};
        window.aoeEasyResolveApplying = { isApplying: true, receipt: [] };

        try {
            const baseRolledInstances = extractRolledInstances(pf2eDamageRoll);
            let applyPayload = { targets: aoeData.targets, originItem: originItem, damageTotal: aoeData.damageTotal, messageId: message.id };
            applyPayload = await game.modules.get(MODULE_ID).api.runInterceptors("preApplyDamage", applyPayload);

            for (const [tokenId, targetData] of Object.entries(applyPayload.targets)) {
                try {
                    const token = canvas.tokens.get(tokenId);
                    if (!token || !token.actor) continue;
                    if (targetData.hasApplied) continue; 

                    const preHP = token.actor.system.attributes.hp?.value ?? 0;
                    const maxHP = token.actor.system.attributes.hp?.max ?? preHP;
                    const preTemp = token.actor.system.attributes.hp?.temp ?? 0;
                    const receiptStartLen = window.aoeEasyResolveApplying.receipt.length;

                    const tokenAudit = {
                        tokenId,
                        tokenName: token.name,
                        tokenImg: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                        itemName: originItem ? originItem.name : (aoeData.itemName || "Effect Resolution"),
                        baseTotal: aoeData.damageTotal ?? null,
                        baseBreakdown: aoeData.damageBreakdown ?? null,
                        rolledInstances: baseRolledInstances,
                        mode: "effectOnly",
                        dos: targetData.degreeOfSuccess || null,
                        isNoSave: !!aoeData.noSave,
                        multiplier: 1,
                        saveSummary: "",
                        scaledInstances: [],
                        scaledSubtotal: 0,
                        appliedPersistent: [],
                        preHP,
                        maxHP,
                        preTemp
                    };

                    window.aoeEasyResolveApplying.activeSaveNote = ""; 
                    window.aoeEasyResolveApplying.activeTokenId = tokenId;

                    const lifeState = getActorLifeState(token.actor);
                    const negativeHealing = lifeState.isVoidHealing;
                    const itemTraits = originItem?.system?.traits?.value || [];
                    let isVitality = itemTraits.includes("vitality") || itemTraits.includes("positive");
                    let isVoid = itemTraits.includes("void") || itemTraits.includes("negative");
                    const isHealingTrait = itemTraits.includes("healing");

                    const rolledTypes = pf2eDamageRoll?.instances?.map(i => i.type).filter(Boolean) || [];
                    const rolledHasVitality = rolledTypes.includes("vitality");
                    const rolledHasVoid = rolledTypes.includes("void");
                    const rolledHasOther = rolledTypes.some(t => t !== "vitality" && t !== "void");

                    const thrallHelperActive = isThrallHelperActive();
                    const cardItemName = aoeData.itemName || originItem?.name || "";
                    const isBomb = thrallHelperActive && (cardItemName.includes("Necrotic Bomb") || cardItemName.includes("Necrotic Blast"));
                    const isHarm = thrallHelperActive && (originItem?.system?.slug === "harm" || cardItemName === "Harm");
                    const hasNativeMastery = !isBomb && !isHarm && !!aoeData.hasMasteryToggle;

                    if (isBomb) {
                        const targetType = message.getFlag("necromancer-thrall-helper", `dmgType_${tokenId}`) || "void";
                        isVitality = (targetType === "vitality");
                        isVoid = (targetType === "void");
                    } else if (hasNativeMastery) {
                        const targetType = targetData.dmgTypeOverride || (rolledHasVitality && !rolledHasVoid ? "vitality" : "void");
                        isVitality = (targetType === "vitality");
                        isVoid = (targetType === "void");
                    } else if (!isHarm && (rolledHasVitality || rolledHasVoid)) {
                        isVitality = rolledHasVitality;
                        isVoid = rolledHasVoid;
                    }

                    let effectType = "standard";
                    let overrideType = null;

                    if (isBomb) {
                        if (isVitality) {
                            effectType = negativeHealing ? "damage" : "none";
                            overrideType = "vitality";
                        } else if (isVoid) {
                            effectType = lifeState.isLiving ? "damage" : "none";
                            overrideType = "void";
                        }
                    } else if (isHarm) {
                        const harmState = message.getFlag("necromancer-thrall-helper", `harmState_${tokenId}`) || "void";
                        if (harmState === "vit") {
                            effectType = negativeHealing ? "damage" : "none";
                            overrideType = "vitality";
                        } else if (harmState === "heal") {
                            effectType = lifeState.isConstruct ? "none" : "heal";
                            overrideType = negativeHealing ? "void" : "vitality";
                        } else {
                            effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "heal" : "damage");
                            overrideType = "void";
                        }
                    } else if (hasNativeMastery) {
                        if (isVitality) {
                            effectType = negativeHealing ? "damage" : "none";
                            overrideType = "vitality";
                        } else if (isVoid) {
                            effectType = lifeState.isLiving ? "damage" : "none";
                            overrideType = "void";
                        }
                    } else {
                        if (isHealingTrait) {
                            if (isVitality && !isVoid) { effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "damage" : "heal"); }
                            else if (isVoid && !isVitality) { effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "heal" : "damage"); }
                            else { effectType = lifeState.isLiving ? "heal" : "none"; }
                        } else if (!rolledHasOther) {
                            if (isVitality && !isVoid) { effectType = negativeHealing ? "damage" : "none"; }
                            else if (isVoid && !isVitality) { effectType = lifeState.isLiving ? "damage" : "none"; }
                        }
                    }

                    if (effectType === "standard" && pf2eDamageRoll && pf2eDamageRoll.instances?.some(i => i.type === "healing")) effectType = lifeState.isLiving ? "heal" : "none";

                    const targetAlliance = token.actor?.alliance;
                    const casterAlliance = originItem?.actor?.alliance || "party";
                    const isAlly = targetAlliance === casterAlliance;
                    const forcedEffect = isAlly ? aoeFlags.allyBaseEffect : aoeFlags.enemyBaseEffect;
                    
                    if (forcedEffect === "heal") effectType = "heal";
                    if (forcedEffect === "immune") effectType = "none";

                    if (effectType === "none") { 
                        tokenAudit.mode = "immune";
                        tokenAudit.multiplier = 0;
                        tokenAudit.saveSummary = "Target is Immune";
                        tokenAudit.postHP = preHP;
                        tokenAudit.postTemp = preTemp;
                        tokenAudit.hpDelta = 0;
                        tokenAudit.tempDelta = 0;
                        window.aoeEasyResolveApplying.receipt.push({
                            tokenId: tokenId, speaker: { alias: token.name }, img: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                            content: `<span style="font-weight: bold; color: #888;">Immune. Takes no damage.</span>`, saveNote: "Target is Immune",
                            forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false },
                            audit: tokenAudit
                        });
                        processedCount++; 
                        msgUpdates[`flags.${MODULE_ID}.targets.${tokenId}.hasApplied`] = true; 
                        continue; 
                    }

                    const isHealEffect = effectType === "heal";
                    const isNoSave = !!aoeData.noSave;
                    if (!targetData.hasRolled && !isHealEffect && !isNoSave) continue;

                    const dos = targetData.degreeOfSuccess || "failure"; 

                    if (targetData.hasRolled) {
                        Hooks.callAll('holodeckAoeSave', { targetDoc: token.actor, targetName: token.name, outcome: dos });
                    }

                    if (aoeData.damageTotal !== undefined && aoeData.damageTotal !== null) {
                        let multiplier = 0;
                        let persistentMultiplier = 0;
                        if (isHealEffect || isNoSave) {
                            multiplier = 1;
                            persistentMultiplier = 1;
                        } else {
                            const isBasic = aoeData.isBasicSave !== false;
                            const customVal = itemMultipliers[dos];
                            if (customVal !== undefined && customVal !== null && customVal.toString().trim() !== "") {
                                multiplier = parseFloat(customVal);
                            } else if (isBasic) {
                                if (dos === "criticalFailure") multiplier = 2;
                                else if (dos === "failure") multiplier = 1;
                                else if (dos === "success") multiplier = 0.5;
                                else if (dos === "criticalSuccess") multiplier = 0;
                            } else if (dos === "criticalFailure" || dos === "failure") {
                                multiplier = 1;
                            }

                            const customPersistVal = itemPersistentMultipliers[dos];
                            if (customPersistVal !== undefined && customPersistVal !== null && customPersistVal.toString().trim() !== "") {
                                persistentMultiplier = parseFloat(customPersistVal);
                            } else if (isBasic) {
                                // PF2e/SF2e standard: persistent damage does not apply on Success or Crit Success
                                if (dos === "criticalFailure") persistentMultiplier = 2;
                                else if (dos === "failure") persistentMultiplier = 1;
                                else persistentMultiplier = 0;
                            } else if (dos === "criticalFailure" || dos === "failure") {
                                persistentMultiplier = 1;
                            }
                        }

                        tokenAudit.dos = dos;
                        tokenAudit.multiplier = multiplier;
                        if (isHealEffect) {
                            tokenAudit.mode = "heal";
                            tokenAudit.saveSummary = "Healing Applied (x1)";
                        } else if (isNoSave) {
                            tokenAudit.saveSummary = `Auto-Hit (x1)`;
                            window.aoeEasyResolveApplying.activeSaveNote = `Auto-Hit (x1)`;
                        } else {
                            const dosMap = { "criticalSuccess": "Crit Success", "success": "Success", "failure": "Failure", "criticalFailure": "Crit Failure" };
                            tokenAudit.saveSummary = `Save: ${dosMap[dos] || dos} (x${multiplier})`;
                            window.aoeEasyResolveApplying.activeSaveNote = `Save Mitigation: ${dosMap[dos] || dos} (x${multiplier})`;
                        }

                        if (multiplier > 0 || persistentMultiplier > 0) {
                            if (isHealEffect) {
                                const healAmount = aoeData.damageTotal;
                                const currentHP = token.actor.system.attributes.hp.value;
                                const maxHP = token.actor.system.attributes.hp.max;
                                const actualHealed = Math.min(maxHP - currentHP, healAmount);
                                
                                await token.actor.update({ "system.attributes.hp.value": currentHP + actualHealed });

                                try {
                                    if (canvas.ready && actualHealed > 0) {
                                        canvas.interface.createScrollingText(token.center, `+${actualHealed}`, { anchor: CONST.TEXT_ANCHOR_POINTS.TOP, fill: 0x4ade80, direction: CONST.TEXT_ANCHOR_POINTS.UP });
                                    }
                                } catch (err) {}
                                
                                window.aoeEasyResolveApplying.receipt.push({
                                    tokenId: tokenId, speaker: { alias: token.name }, img: token.document.texture.src,
                                    content: `<span style="color: #4ade80; font-weight: bold; text-shadow: 1px 1px 2px black;">Recovered ${actualHealed} HP</span>`, saveNote: "Healing Applied",
                                    forensics: { valueTotal: actualHealed, isHealing: true, mitigatedTotal: 0, isKill: false }
                                });

                            } else {
                                let damageToApply = null;
                                let appliedPersistent = [];
                                const hadRolledInstances = !!(pf2eDamageRoll?.instances?.length > 0);
                                let skippedImmuneInstance = false;

                                if (pf2eDamageRoll) {
                                    try {
                                        let formulaParts = [];
                                        if (pf2eDamageRoll.instances) {
                                            for (const inst of pf2eDamageRoll.instances) {
                                                const isPersistent = inst.persistent || inst.category === "persistent" || inst.options?.has?.("persistent") || inst.options?.includes?.("persistent");
                                                const rawType = inst.type || "untyped";
                                                const flavor = (overrideType && ["void", "vitality", "negative", "positive", "untyped"].includes(rawType)) ? overrideType : rawType;

                                                const baseTotal = inst.total !== undefined ? inst.total : (aoeData.damageTotal || 0);
                                                const wasOverridden = rawType !== flavor;

                                                if (flavor === "vitality" && !lifeState.isVoidHealing) {
                                                    skippedImmuneInstance = true;
                                                    tokenAudit.scaledInstances.push({
                                                        rawTotal: baseTotal, scaledTotal: 0, rawTypeLabel: titleCaseLabel(rawType),
                                                        finalTypeLabel: titleCaseLabel(flavor), wasOverridden, isPersistent,
                                                        skippedReason: "Living target immune to Vitality"
                                                    });
                                                    continue;
                                                }
                                                if (flavor === "void" && !lifeState.isLiving) {
                                                    skippedImmuneInstance = true;
                                                    tokenAudit.scaledInstances.push({
                                                        rawTotal: baseTotal, scaledTotal: 0, rawTypeLabel: titleCaseLabel(rawType),
                                                        finalTypeLabel: titleCaseLabel(flavor), wasOverridden, isPersistent,
                                                        skippedReason: "Undead/Construct immune to Void"
                                                    });
                                                    continue;
                                                }

                                                if (isPersistent) {
                                                    if (persistentMultiplier > 0) {
                                                        let pFormula = inst.head?.expression || inst.total?.toString() || "0";
                                                        if (persistentMultiplier !== 1) pFormula = `(${pFormula}) * ${persistentMultiplier}`;
                                                        appliedPersistent.push({ formula: pFormula, type: flavor });
                                                        tokenAudit.scaledInstances.push({
                                                            rawTotal: baseTotal, scaledTotal: 0, rawTypeLabel: titleCaseLabel(rawType),
                                                            finalTypeLabel: titleCaseLabel(flavor), wasOverridden, isPersistent: true,
                                                            persistentFormula: pFormula
                                                        });
                                                    } else {
                                                        tokenAudit.scaledInstances.push({
                                                            rawTotal: baseTotal, scaledTotal: 0, rawTypeLabel: titleCaseLabel(rawType),
                                                            finalTypeLabel: titleCaseLabel(flavor), wasOverridden, isPersistent: true,
                                                            skippedReason: "No persistent damage on this save outcome"
                                                        });
                                                    }
                                                } else {
                                                    const scaled = Math.floor(baseTotal * multiplier);
                                                    formulaParts.push(`${scaled}[${flavor}]`);
                                                    tokenAudit.scaledInstances.push({
                                                        rawTotal: baseTotal, scaledTotal: scaled, rawTypeLabel: titleCaseLabel(rawType),
                                                        finalTypeLabel: titleCaseLabel(flavor), wasOverridden, isPersistent: false
                                                    });
                                                }
                                            }
                                        }
                                        if (formulaParts.length > 0) {
                                            damageToApply = await new pf2eDamageClass(formulaParts.join(", ")).evaluate();
                                        }
                                    } catch (e) { 
                                        console.warn("AoE Easy Resolve | Failed to rebuild scaled DamageRoll.", e); 
                                    }
                                } 
                                
                                if (!damageToApply && !hadRolledInstances) {
                                    const fallbackTotal = Math.floor((aoeData.damageTotal || 0) * multiplier);
                                    const fallbackFlavor = overrideType || "untyped";
                                    damageToApply = await new pf2eDamageClass(`${fallbackTotal}[${fallbackFlavor}]`).evaluate();
                                }

                                const immediateTotal = damageToApply?.total || 0;
                                tokenAudit.scaledSubtotal = immediateTotal;
                                tokenAudit.appliedPersistent = appliedPersistent;
                                tokenAudit.mode = (!damageToApply && skippedImmuneInstance && appliedPersistent.length === 0) ? "immune" : "damage";

                                if (!damageToApply && skippedImmuneInstance && appliedPersistent.length === 0) {
                                    window.aoeEasyResolveApplying.receipt.push({
                                        tokenId: tokenId, speaker: { alias: token.name }, img: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                                        content: `<span style="font-weight: bold; color: #888;">Immune. Takes no damage.</span>`, saveNote: "Target is Immune",
                                        forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false }
                                    });
                                } else if (!damageToApply && appliedPersistent.length === 0) {
                                    tokenAudit.mode = "noDamage";
                                    window.aoeEasyResolveApplying.receipt.push({
                                        tokenId: tokenId, speaker: { alias: token.name }, img: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                                        content: `<span style="font-weight: bold; color: #888;">Takes no damage.</span>`, saveNote: window.aoeEasyResolveApplying.activeSaveNote || "Saved",
                                        forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false }
                                    });
                                } else if (damageToApply && (immediateTotal > 0 || (immediateTotal === 0 && appliedPersistent.length === 0))) {
                                    let extraTraits = new Set();
                                    if (aoeData.templateId || aoeFlags.isAreaDamage) {
                                        extraTraits.add("area-damage"); 
                                        extraTraits.add("area-effect"); 
                                    }
                                    if (itemHasDamage) extraTraits.add("damaging-effect");

                                    try {
                                        if (token.actor.applyDamage) {
                                            const pf2eOriginItem = originItem?.documentName === "Item" ? originItem : null;
                                            window.aoeEasyResolveApplying.capturingDamage = true;
                                            try {
                                                await token.actor.applyDamage({ damage: damageToApply, token: token.document, item: pf2eOriginItem, rollOptions: extraTraits });
                                            } finally {
                                                window.aoeEasyResolveApplying.capturingDamage = false;
                                            }
                                        } else {
                                            throw new Error("PF2e applyDamage API not found on actor."); 
                                        }
                                    } catch (error) {
                                        console.warn(`AoE Easy Resolve | Native applyDamage failed for ${token.name}. Using raw HP fallback.`, error);
                                        try {
                                            const currentHP = token.actor.system.attributes.hp.value;
                                            await token.actor.update({ "system.attributes.hp.value": Math.max(0, currentHP - immediateTotal) });
                                            
                                            window.aoeEasyResolveApplying.receipt.push({
                                                tokenId: tokenId,
                                                speaker: { alias: token.name },
                                                img: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                                                content: `<span style="color: #ff8c00; font-weight: bold;">Took ${immediateTotal} Damage (Fallback)</span>`,
                                                saveNote: window.aoeEasyResolveApplying.activeSaveNote,
                                                forensics: { valueTotal: immediateTotal, isHealing: false, mitigatedTotal: 0, isKill: false }
                                            });
                                        } catch (fallbackError) { }
                                    }
                                }
                                

                                if (appliedPersistent.length > 0) {
                                    for (const p of appliedPersistent) {
                                        try {
                                            const baseCondition = getSystemConditionManager()?.getCondition("persistent-damage")?.toObject();
                                            if (!baseCondition) continue;
                                            baseCondition.system.persistent = { formula: p.formula, damageType: p.type, dc: 15 };
                                            await token.actor.createEmbeddedDocuments("Item", [baseCondition]);
                                        } catch (err) { }
                                    }

                                    const pStrings = appliedPersistent.map(p => `${p.formula} ${p.type}`);
                                    if (immediateTotal > 0 && window.aoeEasyResolveApplying.receipt.length > 0) {
                                        const lastEntry = window.aoeEasyResolveApplying.receipt[window.aoeEasyResolveApplying.receipt.length - 1];
                                        if (lastEntry.tokenId === tokenId) lastEntry.saveNote += `<br><span style="color:#ff6b6b">Persistent:</span> ${pStrings.join(", ")}`;
                                    } else if (immediateTotal === 0) {
                                        window.aoeEasyResolveApplying.receipt.push({
                                            tokenId: tokenId, speaker: { alias: token.name }, img: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                                            content: `<span style="font-weight: bold; color: #ff6b6b;">Takes Persistent Damage</span>`,
                                            saveNote: `${window.aoeEasyResolveApplying.activeSaveNote}<br><span style="color:#ff6b6b">Persistent:</span> ${pStrings.join(", ")}`,
                                            forensics: { valueTotal: immediateTotal, isHealing: false, mitigatedTotal: 0, isKill: false }
                                        });
                                    }
                                }
                            }
                        } else {
                            tokenAudit.mode = "noDamage";
                            tokenAudit.scaledSubtotal = 0;
                            window.aoeEasyResolveApplying.receipt.push({
                                tokenId: tokenId, speaker: { alias: token.name }, img: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                                content: `<span style="font-weight: bold; color: #888;">Takes no damage.</span>`, saveNote: window.aoeEasyResolveApplying.activeSaveNote || "Complete Mitigation",
                                forensics: { valueTotal: 0, isHealing: false, mitigatedTotal: 0, isKill: false }
                            });
                        }
                    }

                    const postHP = token.actor.system.attributes.hp?.value ?? preHP;
                    const postTemp = token.actor.system.attributes.hp?.temp ?? preTemp;
                    tokenAudit.postHP = postHP;
                    tokenAudit.postTemp = postTemp;
                    tokenAudit.hpDelta = postHP - preHP;
                    tokenAudit.tempDelta = postTemp - preTemp;
                    if (tokenAudit.mode === "heal") tokenAudit.scaledSubtotal = Math.max(0, tokenAudit.hpDelta);

                    if (window.aoeEasyResolveApplying.receipt.length > receiptStartLen) {
                        const targetEntry = window.aoeEasyResolveApplying.receipt[receiptStartLen];
                        if (targetEntry && targetEntry.tokenId === tokenId) {
                            targetEntry.hpDelta = tokenAudit.hpDelta;
                            targetEntry.tempDelta = tokenAudit.tempDelta;
                            targetEntry.audit = tokenAudit;
                        }
                    } else if (tokenAudit.mode === "damage") {
                        const lostTotal = Math.max(0, -tokenAudit.hpDelta) + Math.max(0, -tokenAudit.tempDelta);
                        window.aoeEasyResolveApplying.receipt.push({
                            tokenId,
                            speaker: { alias: token.name },
                            img: token.document?.texture?.src || "icons/svg/mystery-man.svg",
                            content: lostTotal > 0 ? `<span style="font-weight: bold;">${lostTotal} damage.</span>` : `<span style="font-weight: bold; color: #888;">No damage.</span>`,
                            saveNote: window.aoeEasyResolveApplying.activeSaveNote || "",
                            hpDelta: tokenAudit.hpDelta,
                            tempDelta: tokenAudit.tempDelta,
                            audit: tokenAudit,
                            forensics: { valueTotal: lostTotal, isHealing: false, mitigatedTotal: 0, isKill: postHP <= 0 }
                        });
                    }

                    const saveContext = aoeData.isReactive ? "reactiveSave" : "save";
                    await executeEffectRules([token], saveContext, dos, originItem, message.actor, activeRegionDoc, {
                        originPoint: aoeData.originPoint || null,
                        variantId: aoeData.variantId || null
                    });

                    const effectOnlyEntry = window.aoeEasyResolveApplying.receipt.find(r => r.tokenId === tokenId && !r.audit);
                    if (effectOnlyEntry) effectOnlyEntry.audit = tokenAudit;
                    
                    processedCount++; 
                    msgUpdates[`flags.${MODULE_ID}.targets.${tokenId}.hasApplied`] = true;
                    
                } catch (targetErr) {
                    console.error(`AoE Easy Resolve | Network latency interrupted target ${tokenId}. Skipping to next.`, targetErr);
                }
            }
        } catch (fatalErr) {
            console.error("AoE Easy Resolve | Fatal error during Apply loop.", fatalErr);
        } finally {
            const receiptList = window.aoeEasyResolveApplying.receipt;
            window.aoeEasyResolveApplying = null;

            if (receiptList.length > 0) {
                const title = aoeData.itemName || (originItem ? originItem.name : "Effect Resolution");
                const totalDmg = aoeData.damageTotal;
                const dmgBreakdown = aoeData.damageBreakdown;
                
                let headerExtra = "";
                if (totalDmg !== undefined && totalDmg !== null) {
                    const baseTooltip = (aoeData.damageTooltip || "Base Damage Roll").replace(/"/g, '&quot;');
                    headerExtra = `<div style="margin-top: 4px;"><span class="aer-receipt-base-roll" data-tooltip="${baseTooltip}" data-tooltip-direction="UP">Base Roll: ${dmgBreakdown || totalDmg} <i class="fas fa-info-circle" style="font-size: 0.85em; opacity: 0.8;"></i></span></div>`;
                }
                
                const escNote = foundry.utils.escapeHTML ?? (t => String(t));
                const rawGmNote = aoeData.gmNote || aoeFlags.gmNote || "";
                const gmNoteBanner = rawGmNote
                    ? `<div class="aer-gm-note-banner"><i class="fas fa-sticky-note"></i> <span>${escNote(rawGmNote)}</span></div>`
                    : "";

                let receiptHtml = `<div class="aoe-easy-resolve-card">
                    <header style="text-align: center; margin-bottom: 10px; border-bottom: 2px solid #333; padding-bottom: 5px;">
                        <h2 style="margin: 0; font-size: 1.5em;">${title}</h2>
                        <div style="font-weight: bold; font-size: 1em; color: #888;">Resolution Summary</div>
                        ${headerExtra}
                    </header>
                    ${gmNoteBanner}
                    <div class="targets-section" style="display: flex; flex-direction: column; gap: 4px;">`;

                for (let entry of receiptList) {
                    const tokenName = entry.speaker?.alias || "Target";
                    const tokenImg = entry.img || "icons/svg/mystery-man.svg";
                    
                    const targetData = aoeData.targets[entry.tokenId];
                    let rowBg = "rgba(0, 0, 0, 0.2)"; 
                    
                    if (targetData) {
                        if (targetData.isHealing) {
                            rowBg = "rgba(46, 204, 113, 0.15)"; 
                        } else {
                            const dos = targetData.degreeOfSuccess;
                            if (dos === "criticalSuccess") rowBg = "rgba(212, 175, 55, 0.15)";
                            else if (dos === "success") rowBg = "rgba(52, 152, 219, 0.15)"; 
                            else if (dos === "failure") rowBg =  "rgba(0, 0, 0, 0.4)"; 
                            else if (dos === "criticalFailure") rowBg = "rgba(231, 76, 60, 0.15)";
                        }
                    }

                    let cleanContent = (entry.flavor || "") + " " + (entry.content || "");
                  
                  cleanContent = cleanContent.replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, "");
                  cleanContent = cleanContent.replace(/<a\b[^>]*data-action=["']?revert-(damage|healing)["']?[^>]*>[\s\S]*?<\/a>/gi, "");
                  cleanContent = cleanContent.replace(/<i\b[^>]*class=["'][^"']*(?:info-circle|circle-info|iwr)[^"']*["'][^>]*>\s*<\/i>/gi, "");
                  cleanContent = cleanContent.replace(/<span class=["']?transparent["']?[\s\S]*?<\/span>/gi, "");
                  cleanContent = cleanContent.replace(/<span class=["']?statement["']?[\s\S]*?<\/span>/gi, "");
                  
                  const escapedName = tokenName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                  cleanContent = cleanContent.replace(new RegExp(escapedName, "i"), "");
                  cleanContent = cleanContent.replace(/<(strong|b|span|div)[^>]*>\s*<\/\1>/gi, "");
                  cleanContent = cleanContent.replace(/^(<[^>]+>|\s)*('s)?\s*takes\s+/i, "$1");
                  cleanContent = cleanContent.replace(/(>|^)\s*([a-z])/i, (match, p1, p2) => p1 + p2.toUpperCase());
                  
                  cleanContent = cleanContent.trim();

                  const hasUndoableDelta = (entry.hpDelta || 0) !== 0 || (entry.tempDelta || 0) !== 0 || !!entry.movementUndo;
                  const undoBtnHtml = hasUndoableDelta
                      ? `<button type="button" class="aer-undo-damage-btn" data-token-id="${entry.tokenId}" data-tooltip="Undo Applied Damage / Healing"><i class="fas fa-undo"></i></button>`
                      : "";

                  const finalContent = `
                  <div class="aer-receipt-wrapper">
                      <div class="aer-receipt-main">
                          <span class="aer-receipt-text">${cleanContent}</span>
                          ${undoBtnHtml}
                          <i class="fas fa-info-circle aer-info-icon" data-token-id="${entry.tokenId}" style="color: var(--aer-border); cursor: help; flex-shrink: 0;"></i>
                      </div>
                      ${entry.appliedConditions && entry.appliedConditions.length > 0 ? `<div class="aer-receipt-chips">${entry.appliedConditions.join("")}</div>` : ""}
                  </div>`;

                   receiptHtml += `<div class="aer-receipt-row" data-token-id="${entry.tokenId}" data-row-type="${targetData?.isHealing ? 'heal' : (targetData?.degreeOfSuccess || 'none')}">
                        <div style="display: flex; align-items: center; gap: 8px; width: 45%; flex-shrink: 0; padding-right: 6px; border-right: 1px solid rgba(255,255,255,0.1);">
                            <img src="${tokenImg}" width="28" height="28" style="border: none; border-radius: 4px; flex-shrink: 0; object-fit: cover; background: rgba(0,0,0,0.3);" />
                            <span class="aer-target-name" title="${tokenName}">${tokenName}</span>
                        </div>
                        <div class="receipt-content-wrapper" style="font-size: 0.95em; line-height: 1.2; flex: 1; text-align: right; display: flex; align-items: center; justify-content: flex-end; gap: 6px; padding-left: 6px;">
                            ${finalContent}
                        </div>
                    </div>`;
                }
                receiptHtml += `</div></div>`;

                let parserData = receiptList.map(entry => {
                    return {
                        tokenId: entry.tokenId,
                        targetName: entry.speaker?.alias || "Unknown",
                        valueTotal: entry.forensics?.valueTotal || 0,
                        isHealing: entry.forensics?.isHealing || false,
                        mitigatedTotal: entry.forensics?.mitigatedTotal || 0,
                        isKill: entry.forensics?.isKill || false
                    };
                });

                const undoData = {};
                const receiptData = {};

                for (const entry of receiptList) {
                    const hpDelta = entry.hpDelta || 0;
                    const tempDelta = entry.tempDelta || 0;

                    if (hpDelta !== 0 || tempDelta !== 0 || entry.movementUndo) {
                        undoData[entry.tokenId] = { hpDelta, tempDelta, movement: entry.movementUndo || null, reverted: false };
                    }

                    const a = entry.audit || {
                        tokenId: entry.tokenId,
                        tokenName: entry.speaker?.alias || "Target",
                        tokenImg: entry.img || "icons/svg/mystery-man.svg",
                        itemName: title,
                        baseTotal: totalDmg ?? null,
                        baseBreakdown: dmgBreakdown ?? null,
                        rolledInstances: [],
                        mode: "effectOnly",
                        multiplier: 1,
                        saveSummary: entry.saveNote || "",
                        scaledInstances: [],
                        scaledSubtotal: 0,
                        appliedPersistent: [],
                        preHP: 0, postHP: 0, maxHP: 0, preTemp: 0, postTemp: 0
                    };

                    const iwrEntries = entry.iwrEntries || [];
                    const hasUnquantifiedImmunity = iwrEntries.some(e => e.category === "immunity" && e.adjustment === null);
                    const iwrSum = iwrEntries.reduce((acc, e) => acc + (Number.isFinite(e.adjustment) ? e.adjustment : 0), 0);
                    const afterIwr = hasUnquantifiedImmunity ? 0 : Math.max(0, (a.scaledSubtotal || 0) + iwrSum);

                    const actualTotalLoss = Math.max(0, -hpDelta) + Math.max(0, -tempDelta);
                    let overkill = 0;
                    let reconciliationDelta = 0;

                    if (a.mode === "damage") {
                        const hitZero = (a.postHP ?? 1) === 0 && afterIwr > actualTotalLoss && (entry.forensics?.isKill || (entry.forensics?.valueTotal || 0) >= afterIwr);
                        if (hitZero) {
                            overkill = afterIwr - actualTotalLoss;
                        } else if (!(hasUnquantifiedImmunity && actualTotalLoss === 0)) {
                            reconciliationDelta = actualTotalLoss - afterIwr;
                        }
                    }

                    let finalSummary = "0 HP change";
                    if (a.mode === "immune") finalSummary = "Immune (0 HP)";
                    else if (a.mode === "heal") finalSummary = `+${Math.max(0, hpDelta)} HP recovered`;
                    else if (actualTotalLoss > 0) {
                        finalSummary = `${Math.max(0, -hpDelta)} HP lost` + (tempDelta < 0 ? ` (${Math.abs(tempDelta)} Temp)` : "");
                    }

                    const tMeta = aoeData.targets?.[entry.tokenId];
                    receiptData[entry.tokenId] = {
                        ...a,
                        isParty: !!(tMeta?.isParty || isFriendlyOrOwnedToken(resolveSceneTokenDoc(entry.tokenId))),
                        hpDelta,
                        tempDelta,
                        iwrEntries,
                        otherUpdates: entry.otherUpdates || [],
                        afterIwr,
                        reconciliationDelta,
                        overkill,
                        finalSummary,
                        isKill: !!entry.forensics?.isKill,
                        appliedConditions: entry.appliedConditions || []
                    };
                }

                await ChatMessage.create({
                    speaker: ChatMessage.getSpeaker(),
                    content: receiptHtml,
                    flags: {
                        [MODULE_ID]: {
                            isResolutionSummary: true,
                            casterUserId: aoeData.casterUserId || null,
                            actionName: title,
                            origin: originItem ? originItem.uuid : null,
                            parsedResults: parserData,
                            undoData: undoData,
                            receiptData: receiptData
                        }
                    }
                });
            }
        }
        
        if (Object.keys(msgUpdates).length > 0) {
            await freshMessage.update(msgUpdates);
            
            const updatedMessage = game.messages.get(freshMessage.id);
            const newHtmlContent = await renderAoEChatCard(updatedMessage.flags[MODULE_ID], game.user.isGM);
            await updatedMessage.update({ content: newHtmlContent });
        } else {
            $btn.prop("disabled", false).html('<i class="fas fa-heart-broken"></i> Apply Damage & Effects');
        }

        if (processedCount > 0) {
            ui.notifications.info(`AoE Easy Resolve | Processed damage and effects for ${processedCount} targets.`);
        } else {
            ui.notifications.warn("AoE Easy Resolve | All valid targets have already been processed.");
        }

        if (game.user.isGM && aoeData.templateId) {
            let boardDoc = canvas.scene.templates?.get(aoeData.templateId) || canvas.scene.regions?.get(aoeData.templateId);
            
            const hasDuration = !!aoeData.hazardDuration;
            const hasTerrain = aoeFlags.terrainEffect === "difficult" || aoeFlags.terrainEffect === "greater";
            const hasPersistentRules = aoeFlags.rules && Object.values(aoeFlags.rules).some(r => ["tokenEnter", "tokenExit", "tokenMove", "turnStart", "turnEnd"].includes(r.context));
            
            const shouldLinger = hasDuration || hasTerrain || hasPersistentRules || !!aoeFlags.isSustained;

            if (boardDoc && !shouldLinger) {
                const docName = boardDoc.documentName === "Region" ? "Region" : "Template";
                const deleteCb = async () => { 
                    try { await boardDoc.delete(); ui.notifications.info(`AoE Easy Resolve | ${docName} removed.`); } catch(e) { console.error(e); } 
                };

                if (foundry.applications?.api?.DialogV2) {
                   foundry.applications.api.DialogV2.confirm({
                       window: { title: `Remove ${docName}?` },
                       content: `<p>Do you want to remove the effect ${docName.toLowerCase()} from the canvas?</p>`,
                       yes: { callback: deleteCb }
                   });
                } else {
                   new Dialog({
                     title: `Remove ${docName}?`, content: `<p>Do you want to remove the effect ${docName.toLowerCase()} from the canvas?</p>`,
                     buttons: {
                       yes: { icon: '<i class="fas fa-trash"></i>', label: "Yes", callback: deleteCb },
                       no: { icon: '<i class="fas fa-times"></i>', label: "No" }
                     }, default: "yes"
                   }).render(true);
                }
            }
        }
    });
});

// --- VISUAL BURST GENERATOR (Bubbly Pixie Dust - Extended Life) ---
async function createVisualBurst(doc, colorHex) {
    let x = 0;
    let y = 0;
    let radiusPixels = 100;

    const placeable = doc.object;
    if (placeable && placeable.center && placeable.bounds) {
        x = placeable.center.x;
        y = placeable.center.y;
        radiusPixels = Math.max(placeable.bounds.width, placeable.bounds.height) / 2;
    } else {
        x = doc.x ?? 0;
        y = doc.y ?? 0;
        if (doc.documentName === "Region" && doc.shapes?.length > 0) {
            const s = doc.shapes[0];
            x = s.x ?? x;
            y = s.y ?? y;
            radiusPixels = s.radiusX ?? s.radius ?? 150;
            
            if (s.points && s.points.length > 0) {
                let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                for(let i=0; i<s.points.length; i+=2) {
                    minX = Math.min(minX, s.points[i]); maxX = Math.max(maxX, s.points[i]);
                    minY = Math.min(minY, s.points[i+1]); maxY = Math.max(maxY, s.points[i+1]);
                }
                x = minX + (maxX - minX) / 2;
                y = minY + (maxY - minY) / 2;
                radiusPixels = Math.max(maxX - minX, maxY - minY) / 2;
            }
        }
    }

    if (x === undefined || isNaN(x) || y === undefined || isNaN(y)) return;

    try {
        let numericColor = 0x3498db; 
        if (colorHex) {
            const c = Color.from(colorHex);
            if (c && c.valid) numericColor = c.valueOf();
        }

        const container = new PIXI.Container();
        container.x = x;
        container.y = y;
        container.zIndex = 99999;
        
        if (canvas.interface) canvas.interface.addChild(container);
        else if (canvas.effects) canvas.effects.addChild(container);
        else canvas.stage.addChild(container);

        const particles = [];

        const createParticle = (isEdge) => {
            const p = new PIXI.Graphics();
            
            p.beginFill(numericColor, 0.6);
            p.lineStyle(1, numericColor, 1);
            
            const isChonky = Math.random() > 0.8;
            const size = isChonky ? Math.random() * 8 + 6 : Math.random() * 3 + 2; 
            p.drawCircle(0, 0, size);
            p.endFill();
            
            let angle = Math.random() * Math.PI * 2;
            let speed, px, py, vx, vy;
            let life = Math.random() * 120 + 180; 

            if (isEdge) {
                px = Math.cos(angle) * radiusPixels;
                py = Math.sin(angle) * radiusPixels;
                let tangent = angle + Math.PI / 2;
                speed = Math.random() * 1.5 + 0.5; 
                vx = Math.cos(tangent) * speed;
                vy = Math.sin(tangent) * speed;
            } else {
                px = (Math.random() - 0.5) * (radiusPixels * 0.4);
                py = (Math.random() - 0.5) * (radiusPixels * 0.4);
                speed = Math.random() * (radiusPixels / 25) + 0.5; 
                vx = Math.cos(angle) * speed;
                vy = Math.sin(angle) * speed;
            }

            p.x = px;
            p.y = py;
            
            container.addChild(p);
            return { gfx: p, vx, vy, life, maxLife: life };
        };

        for(let i=0; i<50; i++) particles.push(createParticle(true));
        for(let i=0; i<50; i++) particles.push(createParticle(false));

        const ring = new PIXI.Graphics();
        ring.lineStyle(4, numericColor, 0.8);
        ring.drawCircle(0, 0, radiusPixels);
        container.addChild(ring);
        let ringLife = 90; 

        const animateParticles = () => {
            if (!canvas.ready || !container || container.destroyed) {
                canvas.app.ticker.remove(animateParticles);
                return;
            }
            let allDead = true;

            if (ringLife > 0) {
                ringLife--;
                ring.alpha = ringLife / 90;
                ring.scale.set(0.95 + (1 - ringLife/90) * 0.05); 
                allDead = false;
            }

            for (let i = particles.length - 1; i >= 0; i--) {
                let p = particles[i];
                if (p.life > 0) {
                    p.life--;
                    
                    p.gfx.x += p.vx;
                    p.gfx.y += p.vy;
                    
                    p.vx *= 0.98;
                    p.vy *= 0.98;

                    p.gfx.alpha = p.life / p.maxLife;
                    allDead = false;
                } else if (p.gfx.parent) {
                    p.gfx.parent.removeChild(p.gfx);
                    p.gfx.destroy();
                }
            }

            if (allDead) {
                canvas.app.ticker.remove(animateParticles);
                if (container.parent) container.parent.removeChild(container);
                container.destroy({children: true});
            }
        };

        canvas.app.ticker.add(animateParticles);

    } catch (e) {
        console.error("AoE Easy Resolve | Visual Burst failed:", e);
    }
}

// --- SHARED REGION TARGET SCANNER ---
function getTokensInRegion(doc, originItem, overrideElevation = null, variantId = null) {
    const regionObj = doc.object || canvas.regions.get(doc.id);
    const itemFlags = getEffectiveAoEFlags(originItem, variantId);
    const excludeCaster = !!itemFlags.excludeCaster;
    const casterActorId = originItem?.actor?.id;

    // 1. NATIVE V14 LEVEL FILTERING
    const regionLevels = doc.levels?.size > 0
        ? doc.levels
        : (canvas.level?.id ? new Set([canvas.level.id]) : null);

    // 2. OPTIONAL LINE-OF-EFFECT WALL ORIGIN
    let wallOrigin = null;
    const checkWalls = game.settings.get(MODULE_ID, "blockAoEWithWalls") && !!CONFIG.Canvas?.polygonBackends?.move?.testCollision;
    if (checkWalls && doc.shapes?.length === 1) {
        const s = doc.shapes[0];
        if (["circle", "ellipse", "cone", "line"].includes(s.type) && Number.isFinite(s.x) && Number.isFinite(s.y)) {
            wallOrigin = { x: s.x, y: s.y };
        } else if (s.type === "emanation") {
            if (Number.isFinite(s.x) && Number.isFinite(s.y)) {
                wallOrigin = { x: s.x, y: s.y };
            } else if (regionObj?.center && Number.isFinite(regionObj.center.x) && Number.isFinite(regionObj.center.y)) {
                wallOrigin = { x: regionObj.center.x, y: regionObj.center.y };
            }
        }
    }

    let coveredSet = null;
    if (regionObj && canvas.grid?.type !== CONST.GRID_TYPES.GRIDLESS && typeof regionObj._getCoveredGridSpaceOffsets === "function") {
        try {
            const offsets = regionObj._getCoveredGridSpaceOffsets();
            if (Array.isArray(offsets) && offsets.length > 0) {
                coveredSet = new Set(offsets.map(o => `${o.i},${o.j}`));
            }
        } catch (e) {
            console.warn("AoE Easy Resolve | Could not read covered grid offsets, using geometry fallback:", e);
        }
    }

    const bottom = overrideElevation?.bottom ?? doc.elevation?.bottom ?? -Infinity;
    const top = overrideElevation?.top ?? doc.elevation?.top ?? Infinity;

    const placeables = canvas.tokens.placeables.filter(t => {
        if (["loot", "party"].includes(t.actor?.type)) return false;
        if (excludeCaster && casterActorId && t.actor?.id === casterActorId) return false;
        if (regionLevels && t.document.level && !regionLevels.has(t.document.level)) return false;

        const elev = t.document.elevation ?? 0;
        if (elev < bottom || elev > top) return false;

        const gridSize = canvas.dimensions.size;
        const tW = t.document.width || 1;
        const tH = t.document.height || 1;
        const spanW = Math.max(1, Math.ceil(tW));
        const spanH = Math.max(1, Math.ceil(tH));
        const stepX = tW < 1 ? (tW * gridSize) : gridSize;
        const stepY = tH < 1 ? (tH * gridSize) : gridSize;

        for (let w = 0; w < spanW; w++) {
            for (let h = 0; h < spanH; h++) {
                const pointX = t.document.x + (w * gridSize) + (stepX / 2);
                const pointY = t.document.y + (h * gridSize) + (stepY / 2);

                let inSquare = false;
                if (coveredSet && typeof canvas.grid?.getOffset === "function") {
                    const offset = canvas.grid.getOffset({ x: pointX, y: pointY });
                    inSquare = coveredSet.has(`${offset.i},${offset.j}`);
                } else if (regionObj && typeof regionObj.testPoint === "function") {
                    inSquare = regionObj.testPoint({ x: pointX, y: pointY }, t.document.elevation);
                }

                if (!inSquare) continue;

                if (wallOrigin) {
                    try {
                        const blocked = CONFIG.Canvas.polygonBackends.move.testCollision(
                            wallOrigin,
                            { x: pointX, y: pointY },
                            { type: "move", mode: "any" }
                        );
                        if (blocked) continue;
                    } catch (e) {}
                }

                return true;
            }
        }
        return false;
    });

    return placeables.map(t => t.document || t).filter(Boolean);
}

// --- TEMPLATE CONVERSION ENGINE ---
async function generateTemplateCard(doc, cfg) {
    try {
        await new Promise(resolve => setTimeout(resolve, 300));

        const itemFlags = getEffectiveAoEFlags(cfg.originItem, cfg.variantId);
        const activeColor = (itemFlags.useCustomColor && itemFlags.customColor)
            ? itemFlags.customColor
            : (game.user.color?.css || game.user.color || "#3498db");

        const parsedHeight = parseFloat(itemFlags.zoneHeight);
        let customElevation = null;
        if (!isNaN(parsedHeight) && parsedHeight > 0) {
            const casterToken = cfg.originItem?.actor?.getActiveTokens?.()?.[0];
            const baseElev = casterToken?.document?.elevation ?? 0;
            customElevation = { bottom: baseElev, top: baseElev + parsedHeight };
        }

        const rules = Array.isArray(itemFlags.rules) ? itemFlags.rules : Object.values(itemFlags.rules || {});
        const persistentRules = rules.filter(r => ["tokenEnter", "tokenExit", "tokenMove", "turnStart", "turnEnd"].includes(r.context));

        const subscribedEvents = persistentRules.length > 0 
            ? ["tokenEnter", "tokenExit", "tokenMove", "tokenMoveIn", "tokenMoveOut", "tokenMoveWithin", "tokenTurnStart", "tokenTurnEnd"] 
            : [];
            
            const terrainEffect = itemFlags.terrainEffect;
            const hasDuration = !!cfg.hazardDuration;
            const isSustained = !!itemFlags.isSustained;
            const sustainRetrigger = !!itemFlags.sustainRetrigger;
            const casterActorId = cfg.originItem?.actor?.id || null;
            const needsRegion = persistentRules.length > 0 || terrainEffect === "difficult" || terrainEffect === "greater" || hasDuration || isSustained;
    
            if (doc && doc.documentName === "Region" && needsRegion) {
                if (game.user.isGM) {
                    const regionUpdates = {
                        color: activeColor,
                        visibility: CONST.REGION_VISIBILITY?.ALWAYS ?? 2,
                        [`flags.${MODULE_ID}.isAoERegion`]: true,
                        [`flags.${MODULE_ID}.originItemUuid`]: cfg.originItem?.uuid || null,
                        [`flags.${MODULE_ID}.persistentRules`]: persistentRules,
                        [`flags.${MODULE_ID}.saveDC`]: cfg.saveDC,
                        [`flags.${MODULE_ID}.saveType`]: cfg.saveType || "reflex",
                        [`flags.${MODULE_ID}.isBasicSave`]: cfg.isBasicSave ?? true,
                        [`flags.${MODULE_ID}.itemName`]: cfg.itemName || cfg.originItem?.name || doc.name,
                        [`flags.${MODULE_ID}.hazardDamage`]: cfg.hazardDamage || null,
                        [`flags.${MODULE_ID}.castLevel`]: cfg.castLevel || 1,
                        [`flags.${MODULE_ID}.variantId`]: cfg.variantId || null,
                        [`flags.${MODULE_ID}.duration`]: cfg.hazardDuration || null,
                        [`flags.${MODULE_ID}.isSustained`]: isSustained,
                        [`flags.${MODULE_ID}.sustainRetrigger`]: sustainRetrigger,
                        [`flags.${MODULE_ID}.casterActorId`]: casterActorId,
                        [`flags.${MODULE_ID}.casterUserId`]: game.user.id,
                        [`flags.${MODULE_ID}.spawnRound`]: doc.getFlag(MODULE_ID, "spawnRound") ?? game.combat?.round,
                        [`flags.${MODULE_ID}.spawnTurn`]: doc.getFlag(MODULE_ID, "spawnTurn") ?? game.combat?.turn
                    };
                if (customElevation) regionUpdates.elevation = customElevation;
                await doc.update(regionUpdates);

                const hasBehavior = doc.behaviors?.some(b => b.name === `AoE Easy Resolve Controller`);
                if (!hasBehavior && subscribedEvents.length > 0) {
                    await doc.createEmbeddedDocuments("RegionBehavior", [{
                        name: `AoE Easy Resolve Controller`,
                        type: `executeScript`,
                        system: {
                            events: subscribedEvents,
                            source: `console.log('AoE Easy Resolve | Region Behavior Script Firing!', event);\nif (game.modules.get('${MODULE_ID}')?.api?.handleRegionEvent) {\n  game.modules.get('${MODULE_ID}').api.handleRegionEvent(event, '${cfg.originItem.uuid}');\n}`
                        }
                    }]);
                }
                
                const hasTerrainBehavior = doc.behaviors?.some(b => b.name === `AoE Difficult Terrain`);
                if (!hasTerrainBehavior && (terrainEffect === "difficult" || terrainEffect === "greater")) {
                    const cost = terrainEffect === "greater" ? 3 : 2;
                    await doc.createEmbeddedDocuments("RegionBehavior", [{
                        name: "AoE Difficult Terrain",
                        type: "modifyMovementCost",
                        system: { difficulties: { walk: cost, crawl: cost, climb: cost, swim: cost, fly: cost, burrow: cost } }
                    }]);
                }
            } else {
                window.aoeEasyResolveRoute("updateRegion", {
                    sceneId: canvas.scene.id,
                    regionId: doc.id,
                    originItemUuid: cfg.originItem.uuid,
                    persistentRules: persistentRules,
                    saveDC: cfg.saveDC,
                    hazardDuration: cfg.hazardDuration || null,
                    terrainEffect: terrainEffect || "none",
                    userColor: activeColor,
                    elevation: customElevation,
                    saveType: cfg.saveType || "reflex",
                    isBasicSave: cfg.isBasicSave ?? true,
                    itemName: cfg.itemName || cfg.originItem?.name || doc.name,
                    hazardDamage: cfg.hazardDamage || null,
                    castLevel: cfg.castLevel || 1,
                    variantId: cfg.variantId || null,
                    isSustained: isSustained,
                    sustainRetrigger: sustainRetrigger,
                    casterActorId: casterActorId,
                    casterUserId: game.user.id,
                    subscribedEvents: subscribedEvents
                });
            }
        } else if (doc && doc.documentName === "Region" && ((itemFlags.useCustomColor && itemFlags.customColor) || customElevation)) {
            if (game.user.isGM || doc.isOwner) {
                let quickUpdates = {};
                if (itemFlags.useCustomColor && itemFlags.customColor) quickUpdates.color = activeColor;
                if (customElevation) quickUpdates.elevation = customElevation;
                try { await doc.update(quickUpdates); } catch (e) {}
            }
        }

        let targetedTokens = [];

        if (doc) {
            await new Promise(resolve => setTimeout(resolve, 250));
            targetedTokens = getTokensInRegion(doc, cfg.originItem, customElevation, cfg.variantId);
        } else if (cfg.preselectedTargets) {
            const excludeCaster = !!itemFlags.excludeCaster;
            const casterActorId = cfg.originItem?.actor?.id;
            targetedTokens = cfg.preselectedTargets
                .map(t => t.document || t)
                .filter(t => t && (!excludeCaster || t.actor?.id !== casterActorId));
        }

        targetedTokens = targetedTokens.map(t => t.document ? t.document : t).filter(Boolean);

        const shouldLinger = persistentRules.length > 0 || terrainEffect === "difficult" || terrainEffect === "greater" || hasDuration || isSustained;
        if (targetedTokens.length === 0) { 
            ui.notifications.info("AoE Easy Resolve | No targets initially caught or selected."); 
            if (!shouldLinger && doc) {
                const docName = doc.documentName === "Region" ? "Region" : "Template";
                const deleteCb = async () => { 
                    try { await doc.delete(); ui.notifications.info(`AoE Easy Resolve | ${docName} removed.`); } catch(e) { console.error(e); } 
                };

                if (foundry.applications?.api?.DialogV2) {
                   foundry.applications.api.DialogV2.confirm({
                       window: { title: `Remove ${docName}?` },
                       content: `<p>No targets were caught. Do you want to remove the empty ${docName.toLowerCase()} from the canvas?</p>`,
                       yes: { callback: deleteCb }
                   });
                } else {
                   new Dialog({
                     title: `Remove ${docName}?`, content: `<p>No targets were caught. Do you want to remove the empty ${docName.toLowerCase()} from the canvas?</p>`,
                     buttons: {
                       yes: { icon: '<i class="fas fa-trash"></i>', label: "Yes", callback: deleteCb },
                       no: { icon: '<i class="fas fa-times"></i>', label: "No" }
                     }, default: "yes"
                   }).render(true);
                }
            }
            return; 
        }

        if (doc) {
            createVisualBurst(doc, activeColor);
        } else if (cfg.preselectedTargets) {
            cfg.preselectedTargets.forEach(t => {
                createVisualBurst({ x: t.center?.x || t.x, y: t.center?.y || t.y, object: t }, activeColor);
            });
        }

        let tauntNoticeHtml = "";
        const casterActor = cfg.originItem?.actor;
        if (casterActor) {
            const tauntEffect = casterActor.items.find(i => i.getFlag('world', 'guardianTaunter'));
            if (tauntEffect) {
                const guardianId = tauntEffect.getFlag('world', 'guardianTaunter');
                let targetedAllies = false;
                let targetedGuardian = false;

                targetedTokens.forEach(t => {
                    if (t.actor?.id === guardianId) targetedGuardian = true;
                    else if (t.actor?.alliance === 'party') targetedAllies = true;
                });

                if (targetedAllies && !targetedGuardian) {
                    if (cfg.saveDC) {
                        cfg.saveDC -= 1;
                        tauntNoticeHtml = `<div style="color: #d92c2c; background: rgba(217, 44, 44, 0.1); border: 1px solid #d92c2c; padding: 4px; text-align: center; font-weight: bold; margin-bottom: 6px;">Guardian Taunt Penalty:<br>DC Reduced by 1</div>`;
                    }

                    const alreadyOffGuard = casterActor.items.some(i => i.system?.slug === 'taunt-off-guard-penalty');
                    if (!alreadyOffGuard) {
                        const offGuardEffect = {
                            name: "Off-Guard (Taunt Penalty)",
                            type: "effect",
                            img: "systems/pf2e/icons/conditions/off-guard.webp",
                            system: {
                                slug: "taunt-off-guard-penalty",
                                duration: { value: 1, unit: "rounds", expiry: "turn-start" },
                                description: { value: "You ignored a Guardian's taunt. You are Off-Guard." },
                                rules: [
                                    { key: "FlatModifier", selector: "ac", value: -2, type: "circumstance" },
                                    { key: "RollOption", domain: "all", option: "off-guard" }
                                ]
                            }
                        };
                        casterActor.createEmbeddedDocuments("Item", [offGuardEffect]);
                        
                        ChatMessage.create({
                            speaker: ChatMessage.getSpeaker({ actor: casterActor }),
                            flavor: `<strong>Taunt Penalty Triggered!</strong>`,
                            content: `Because ${casterActor.name} caught an ally in their blast without including their taunter, their DC was reduced, and they are now <strong>Off-Guard</strong> until the start of their next turn.`
                        });
                    }
                }
            }
        }

        const itemTraits = cfg.originItem?.system?.traits?.value || [];
        const isVitality = itemTraits.includes("vitality") || itemTraits.includes("positive");
        const isVoid = itemTraits.includes("void") || itemTraits.includes("negative");
        const isHealingTrait = itemTraits.includes("healing");

        const enemyBaseEffect = itemFlags.enemyBaseEffect || "standard";
        const allyBaseEffect = itemFlags.allyBaseEffect || "standard";
        const casterAlliance = cfg.originItem?.actor?.alliance || "party";
        const thrallHelperActive = isThrallHelperActive();
const cardName = cfg.itemName || cfg.originItem?.name || "";
const isThrallHandled = thrallHelperActive && (
    cardName.includes("Necrotic Bomb") ||
    cardName.includes("Necrotic Blast") ||
    cfg.originItem?.system?.slug === "harm" ||
    cardName === "Harm"
);
const enableNativeMastery = !isThrallHandled && hasMasteryOfLifeAndDeath(cfg.originItem?.actor) && (isVitality || isVoid) && !isHealingTrait;

        const targetsData = {};
        targetedTokens.forEach(t => {
            const lifeState = getActorLifeState(t.actor);
            const negativeHealing = lifeState.isVoidHealing;
            let effectType = "standard";
            let dmgTypeOverride = null;

            if (enableNativeMastery) {
                if (lifeState.isConstruct) {
                    effectType = "none";
                } else {
                    dmgTypeOverride = negativeHealing ? "vitality" : "void";
                }
            } else if (isHealingTrait) {
                if (isVitality) effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "damage" : "heal");
                else if (isVoid) effectType = lifeState.isConstruct ? "none" : (negativeHealing ? "heal" : "damage");
                else effectType = lifeState.isLiving ? "heal" : "none";
            } else {
                if (isVitality) effectType = negativeHealing ? "damage" : "none";
                else if (isVoid) effectType = lifeState.isLiving ? "damage" : "none";
            }

            if (effectType === "standard" && cfg.hazardDamage && cfg.hazardDamage.includes("healing")) effectType = negativeHealing ? "none" : "heal";

            const targetAlliance = t.actor?.alliance;
            const isAlly = targetAlliance === casterAlliance;
            const forcedEffect = isAlly ? allyBaseEffect : enemyBaseEffect;
            
            if (forcedEffect === "heal") effectType = "heal";
            if (forcedEffect === "immune") effectType = "none";

            targetsData[t.id] = { 
                id: t.id, name: t.name, img: t.texture.src, isParty: isFriendlyOrOwnedToken(t), hasRolled: false, rollTotal: null, 
                degreeOfSuccess: null, isHealing: effectType === "heal", isImmune: effectType === "none",
                hasApplied: false,
                ...(dmgTypeOverride ? { dmgTypeOverride } : {})
            };
        });
//const itemFlags = cfg.originItem?.flags?.[MODULE_ID] || {};
const hasNativeSave = !!(cfg.originItem?.system?.defense?.save?.statistic);
const noSave = !!itemFlags.noSave || (!itemFlags.useOverride && !hasNativeSave);

        // --- INTERCEPTOR: PRE-RENDER ---
        let payload = {
            targets: targetsData,
            originItem: cfg.originItem,
            itemName: cfg.itemName,
            saveType: cfg.saveType || "reflex",
            saveDC: cfg.saveDC,
            noSave: noSave,
            hazardDamage: cfg.hazardDamage,
            caster: cfg.originItem?.actor
        };
        
        payload = await game.modules.get(MODULE_ID).api.runInterceptors("preRenderCard", payload) || payload;

        const gmReviewMode = game.settings.get(MODULE_ID, "gmReviewMode");

        let htmlContent = await renderAoEChatCard({
            targets: payload.targets,
            itemName: payload.itemName,
            saveType: payload.saveType,
            saveDC: payload.saveDC,
            noSave: payload.noSave,
            pendingReview: gmReviewMode,
            gmNote: itemFlags.gmNote || null,
            templateId: doc ? doc.id : null,
            damageTotal: null
        }, true);

        if (tauntNoticeHtml) {
            htmlContent = tauntNoticeHtml + htmlContent;
        }

        const originPoint = getRegionOriginPoint(doc, cfg.originItem);
        const cardFlags = {
            templateId: doc ? doc.id : null,
            documentName: doc ? doc.documentName : "ManualTarget",
            originPoint: originPoint,
            itemUuid: cfg.originItem ? cfg.originItem.uuid : null,
            variantId: cfg.variantId || null,
            itemName: payload.itemName,
            saveType: payload.saveType,
            saveDC: payload.saveDC,
            noSave: payload.noSave,
            pendingReview: gmReviewMode,
            gmNote: itemFlags.gmNote || null,
            hasMasteryToggle: enableNativeMastery,
            casterUserId: game.user.id,
            isBasicSave: cfg.isBasicSave,
            targets: payload.targets,
            hazardDamage: cfg.hazardDamage || null,
            hazardDuration: cfg.hazardDuration || null,
            isReactive: false,
            originMessageId: cfg.originMessageId,
            castLevel: cfg.castLevel || 1
        };

        if (gmReviewMode && !game.user.isGM) {
            window.aoeEasyResolveRoute("createPendingCard", {
                speaker: ChatMessage.getSpeaker(),
                content: htmlContent,
                flags: cardFlags
            });
            ui.notifications.info("AoE Easy Resolve | Sent to GM for target confirmation.");
        } else {
            const msgData = {
                speaker: ChatMessage.getSpeaker(),
                content: htmlContent,
                flags: { [MODULE_ID]: cardFlags }
            };
            if (gmReviewMode) {
                msgData.whisper = game.users.filter(u => u.isGM).map(u => u.id);
            }
            await ChatMessage.create(msgData);
        }

    } catch (err) {
        console.error("AoE Easy Resolve | CRITICAL ERROR in generateTemplateCard:", err);
    }
}

// --- TEMPLATE CONVERSION ENGINE TRIGGER ---
const executeShapeProcessing = async (doc) => {
    if (game.settings.get(MODULE_ID, "disableAutomation")) return;
    setTimeout(async () => {
        try {
            let cache = window.aoeEasyResolveCache;
            window.aoeEasyResolveCache = null; 

            const docSysFlags = getSystemFlags(doc);
            const regionVariantId = doc.getFlag(MODULE_ID, "variantId") || null;

            if (!cache && docSysFlags.origin?.uuid) {
                const originItem = await resolveOriginUuid(docSysFlags.origin.uuid);
                if (originItem) {
                    const aoeFlags = getEffectiveAoEFlags(originItem, regionVariantId);
                    let finalDC = aoeFlags.useOverride 
                        ? getSystemSaveDC(originItem, aoeFlags.dcType, aoeFlags.saveDC) 
                        : (originItem.system?.defense?.save?.dc?.value || getSystemSaveDC(originItem, "spell"));
                    let finalType = aoeFlags.useOverride ? aoeFlags.saveType : (originItem.system?.defense?.save?.statistic || "reflex");
                    
                    cache = {
                        item: originItem,
                        variantId: regionVariantId,
                        name: aoeFlags._variantLabel ? `${originItem.name} (${aoeFlags._variantLabel})` : originItem.name,
                        dc: aoeFlags.noSave ? null : finalDC,
                        type: finalType,
                        hazardDuration: aoeFlags.hazardDuration || (aoeFlags.isSustained ? "sustained" : null),
                        originMessageId: docSysFlags.messageId || null,
                        castLevel: docSysFlags.origin?.castRank || docSysFlags.origin?.castLevel || resolveCastRank(originItem)
                    };
                }
            }

            if (!cache) return; 

            const activeVariantId = cache.variantId || regionVariantId || null;
            const originItem = cache.item;
            if (originItem) {
                if (originItem.getFlag(MODULE_ID, "ignoreAoE")) return;

                const aoeFlags = getEffectiveAoEFlags(originItem, activeVariantId);
                const hasNativeSave = !!(originItem.system?.defense?.save?.statistic);
                const hasNativeDamage = !!(originItem.system?.damage && Object.keys(originItem.system.damage).length > 0);
                
                const isConfigured = aoeFlags.useOverride || 
                                     aoeFlags.useCustomDamage || 
                                     aoeFlags.provideTemplate || 
                                     (aoeFlags.rules && Object.keys(aoeFlags.rules).length > 0) || 
                                     (aoeFlags.variants && Object.keys(aoeFlags.variants).length > 0) ||
                                     aoeFlags.enableMultiTarget ||
                                     aoeFlags.isAreaDamage ||
                                     hasNativeSave ||
                                     hasNativeDamage ||
                                     aoeFlags.hazardDuration || 
                                     aoeFlags.isSustained ||
                                     aoeFlags.gmNote ||
                                     aoeFlags.terrainEffect === "difficult" || 
                                     aoeFlags.terrainEffect === "greater";
                if (!isConfigured) {
                    console.log("AoE Easy Resolve | Spell is an unconfigured utility. Ignoring template.");
                    return;
                }
            }

            let saveType = cache.type || "reflex"; 
            let saveDC = cache.dc;
            let isBasicSave = cache.isBasicSave ?? true;

            if (originItem) {
                if (cache.isBasicSave === undefined) {
                    isBasicSave = originItem.system?.defense?.save?.basic ?? true;
                }
                const aoeFlags = getEffectiveAoEFlags(originItem, activeVariantId);
                if (aoeFlags && aoeFlags.useOverride) {
                    saveType = aoeFlags.saveType || saveType;
                    saveDC = aoeFlags.noSave ? null : (getSystemSaveDC(originItem, aoeFlags.dcType, aoeFlags.saveDC) || saveDC);
                    if (aoeFlags.isBasicSave !== undefined) isBasicSave = aoeFlags.isBasicSave;
                }
            }

            await generateTemplateCard(doc, {
                itemName: cache.name, 
                saveType: saveType, 
                saveDC: saveDC, 
                isBasicSave: isBasicSave, 
                originItem: originItem, 
                variantId: activeVariantId,
                hazardDamage: cache.hazardDamage || null,
                hazardDuration: cache.hazardDuration || null,
                originMessageId: cache.originMessageId,
                castLevel: cache.castLevel || docSysFlags.origin?.castRank || docSysFlags.origin?.castLevel || resolveCastRank(originItem)
            });

            if (canvas.activeLayer.name !== "TokenLayer") canvas.tokens.activate();

        } catch (err) { 
            console.error(`${MODULE_ID} | Error generating chat card:`, err); 
        }
    }, 150);
};

Hooks.on("createRegion", (doc, options, userId) => {
    if (game.user.id !== userId) return;
    if (doc.getFlag(MODULE_ID, "isAoERegion")) return; 
    executeShapeProcessing(doc);
});

Hooks.on("deleteRegion", async (doc, options, userId) => {
    if (game.user.id !== userId) return;

    setTimeout(async () => {
        const allTokens = doc.parent.tokens.contents;
        for (let t of allTokens) {
            if (!t.actor) continue;
            
            const effectsToDelete = t.actor.items.filter(i => 
                (i.type === "effect" || i.type === "condition") && 
                i.getFlag(MODULE_ID, "originRegion") === doc.id
            ).map(i => i.id);

            if (effectsToDelete.length > 0) {
                try {
                    await t.actor.deleteEmbeddedDocuments("Item", effectsToDelete);
                    console.log(`AoE Easy Resolve | Region expired. Swept ${effectsToDelete.length} orphaned effects from ${t.name}.`);
                } catch(e) {}
            }
        }
    }, 100);
});

Hooks.on("createRegion", (region) => {
    if (!window.aoeEasyResolveSpawnImmunity) window.aoeEasyResolveSpawnImmunity = {};
    window.aoeEasyResolveSpawnImmunity[region.id] = Date.now();
});

// --- AUTO-JANITOR: COMBAT DURATION CLEANUP ---
// --- AUTO-JANITOR: COMBAT DURATION CLEANUP ---
Hooks.on("updateCombat", async (combat, changed, options, userId) => {
    if (!game.user.isGM) return;
    if (game.users.activeGM && game.user.id !== game.users.activeGM.id) return;
    if (!("round" in changed) && !("turn" in changed)) return;

    const targetScene = combat.scene || canvas.scene;
    if (!targetScene) return;

    const currentTurn = combat.turn ?? 0;
    const aoeRegions = targetScene.regions.filter(r => r.getFlag(MODULE_ID, "isAoERegion") && r.getFlag(MODULE_ID, "duration"));

    for (let region of aoeRegions) {
        const duration = parseInt(region.getFlag(MODULE_ID, "duration"));
        if (isNaN(duration)) continue;

        let spawnRound = region.getFlag(MODULE_ID, "spawnRound");
        let spawnTurn = region.getFlag(MODULE_ID, "spawnTurn");

        if (spawnRound === undefined) {
            await region.update({
                [`flags.${MODULE_ID}.spawnRound`]: combat.round,
                [`flags.${MODULE_ID}.spawnTurn`]: currentTurn
            });
            continue;
        }

        const roundsElapsed = combat.round - spawnRound;
        const isExpired = roundsElapsed > duration || (roundsElapsed === duration && currentTurn >= (spawnTurn ?? 0));

        if (isExpired) {
            console.log(`AoE Easy Resolve | Duration expired! Sweeping region "${region.name}" off the board.`);
            try {
                await region.delete();
            } catch (e) {
                console.error("AoE Easy Resolve | Failed to delete region", e);
            }
        }
    }
    // --- SUSTAINED ZONE TURN PROMPT ---
    const activeActorId = combat.combatant?.actorId;
    if (!activeActorId) return;

    const sustainedRegions = targetScene.regions.filter(r =>
        r.getFlag(MODULE_ID, "isAoERegion") &&
        r.getFlag(MODULE_ID, "isSustained") &&
        r.getFlag(MODULE_ID, "casterActorId") === activeActorId
    );

    for (let region of sustainedRegions) {
        const spawnRound = region.getFlag(MODULE_ID, "spawnRound");
        const spawnTurn = region.getFlag(MODULE_ID, "spawnTurn");
        if (spawnRound === combat.round && (spawnTurn ?? 0) === currentTurn) continue;

        const lastPrompted = region.getFlag(MODULE_ID, "lastSustainPromptRound");
        if (lastPrompted === combat.round) continue;

        await region.setFlag(MODULE_ID, "lastSustainPromptRound", combat.round);

        const rName = region.getFlag(MODULE_ID, "itemName") || region.name;
        const canRetrigger = !!region.getFlag(MODULE_ID, "sustainRetrigger");
        const casterUserId = region.getFlag(MODULE_ID, "casterUserId");
        const gmIds = game.users.filter(u => u.isGM).map(u => u.id);
        const whisperIds = [...new Set([...gmIds, ...(casterUserId ? [casterUserId] : [])])];

        const retriggerBtn = canRetrigger
            ? `<button type="button" class="aer-sustain-action-btn" data-sustain-action="rescan" style="flex:1;"><i class="fas fa-sync-alt"></i> Sustain &amp; Re-Scan</button>`
            : "";

        await ChatMessage.create({
            speaker: ChatMessage.getSpeaker({ actor: combat.combatant?.actor }),
            whisper: whisperIds,
            content: `
                <div class="aoe-easy-resolve-card">
                    <header class="aer-chat-header" style="margin-bottom: 6px;">
                        <h2 style="font-size: 1.15em;">${rName}</h2>
                        <div style="font-size: 0.85em; color: #f1c40f;">Sustained Zone - Round ${combat.round}</div>
                    </header>
                    <div style="display: flex; gap: 4px; flex-wrap: wrap;">
                        <button type="button" class="aer-sustain-action-btn" data-sustain-action="sustain" style="flex:1; background: rgba(46, 204, 113, 0.2); border-color: #2ecc71;"><i class="fas fa-check"></i> Sustain</button>
                        ${retriggerBtn}
                        <button type="button" class="aer-sustain-action-btn" data-sustain-action="dismiss" style="flex:1; background: rgba(231, 76, 60, 0.2); border-color: #e74c3c;"><i class="fas fa-times"></i> Dismiss</button>
                    </div>
                </div>
            `,
            flags: {
                [MODULE_ID]: {
                    isSustainPrompt: true,
                    sceneId: targetScene.id,
                    regionId: region.id,
                    casterUserId: casterUserId
                }
            }
        });
    }
});