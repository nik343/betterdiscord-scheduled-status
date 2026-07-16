/**
 * @name ScheduledStatus
 * @author Nik343, Codex
 * @description Schedule recurring Discord presence statuses, including overnight windows.
 * @version 1.0.9
 * @source https://github.com/nik343/betterdiscord-scheduled-status
 */

module.exports = class ScheduledStatus {
    static STATUS_LABELS = {
        online: "Online",
        idle: "Idle",
        dnd: "Do Not Disturb",
        invisible: "Invisible",
    };

    static DEFAULT_SETTINGS = {
        rules: [
            {
                id: "default-work-schedule",
                name: "Work",
                status: "dnd",
                start: "09:00",
                end: "17:00",
                days: [1, 2, 3, 4, 5],
                enabled: true,
            },
        ],
        enforceDuringWindow: true,
        restoreStrategy: "previous",
        restoreOnStop: true,
        showNotifications: true,
    };

    constructor(meta) {
        this.meta = meta;
        this.api = new BdApi(meta.name);
        this.settings = this.loadSettings();
        this.runtime = this.loadRuntime();
        this.statusStore = null;
        this.statusUpdater = null;
        this.timer = null;
        this.started = false;
        this.evaluating = false;
        this.evaluationPending = false;
        this.panelStatusNode = null;
        this.boundCheck = () => this.evaluate("Discord resumed");
    }

    start() {
        this.started = true;

        try {
            this.findStatusModules();
        } catch (error) {
            this.started = false;
            this.api.Logger.error("Could not find Discord's status modules.", error);
            this.api.UI.alert(
                "ScheduledStatus could not start",
                "Discord's internal status module was not found. Discord may have changed it in an update. Reload Discord and try again.",
            );
            return;
        }

        window.addEventListener("focus", this.boundCheck);
        window.addEventListener("online", this.boundCheck);
        document.addEventListener("visibilitychange", this.boundCheck);

        void this.evaluate("Plugin started");
        this.scheduleNextCheck();
    }

    stop() {
        this.started = false;
        clearTimeout(this.timer);
        this.timer = null;
        window.removeEventListener("focus", this.boundCheck);
        window.removeEventListener("online", this.boundCheck);
        document.removeEventListener("visibilitychange", this.boundCheck);

        if (this.settings.restoreOnStop && this.runtime.activeRuleId) {
            void this.finishActiveSchedule("Plugin disabled");
        } else if (this.runtime.activeRuleId) {
            this.clearRuntime();
        }
    }

    findStatusModules() {
        this.statusStore = this.api.Webpack.getModule(
            (module) =>
                module &&
                typeof module.getName === "function" &&
                module.getName() === "UserSettingsProtoStore",
            {first: true, searchExports: true},
        );

        this.statusUpdater = this.api.Webpack.getModule(
            (module) =>
                module?.ProtoClass?.typeName?.endsWith(".PreloadedUserSettings") &&
                typeof module.updateAsync === "function",
            {first: true, searchExports: true},
        );

        if (!this.statusStore || !this.statusUpdater) {
            throw new Error("UserSettingsProtoStore or its updater is unavailable.");
        }
    }

    loadSettings() {
        const saved = this.api.Data.load("settings") || {};
        const defaults = ScheduledStatus.DEFAULT_SETTINGS;
        const rules = Array.isArray(saved.rules) ? saved.rules : defaults.rules;

        return {
            enforceDuringWindow:
                typeof saved.enforceDuringWindow === "boolean"
                    ? saved.enforceDuringWindow
                    : defaults.enforceDuringWindow,
            restoreStrategy: ["previous", "online", "leave"].includes(saved.restoreStrategy)
                ? saved.restoreStrategy
                : defaults.restoreStrategy,
            restoreOnStop:
                typeof saved.restoreOnStop === "boolean"
                    ? saved.restoreOnStop
                    : defaults.restoreOnStop,
            showNotifications:
                typeof saved.showNotifications === "boolean"
                    ? saved.showNotifications
                    : defaults.showNotifications,
            rules: rules.map((rule, index) => this.normalizeRule(rule, index)),
        };
    }

    normalizeRule(rule, index) {
        const validStatuses = Object.keys(ScheduledStatus.STATUS_LABELS);
        const days = Array.isArray(rule?.days)
            ? [...new Set(rule.days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))]
            : [0, 1, 2, 3, 4, 5, 6];

        return {
            id: typeof rule?.id === "string" && rule.id ? rule.id : this.createId(),
            name:
                typeof rule?.name === "string" && rule.name.trim()
                    ? rule.name.slice(0, 80)
                    : `Schedule ${index + 1}`,
            status: validStatuses.includes(rule?.status) ? rule.status : "idle",
            start: this.isTime(rule?.start) ? rule.start : "23:30",
            end: this.isTime(rule?.end) ? rule.end : "08:00",
            days,
            enabled: typeof rule?.enabled === "boolean" ? rule.enabled : true,
        };
    }

    loadRuntime() {
        const saved = this.api.Data.load("runtime") || {};
        return {
            activeRuleId: typeof saved.activeRuleId === "string" ? saved.activeRuleId : null,
            previousStatus: this.isStatus(saved.previousStatus) ? saved.previousStatus : null,
            lastAppliedStatus: this.isStatus(saved.lastAppliedStatus) ? saved.lastAppliedStatus : null,
        };
    }

    saveSettings() {
        this.api.Data.save("settings", this.settings);
    }

    saveRuntime() {
        this.api.Data.save("runtime", this.runtime);
    }

    clearRuntime() {
        this.runtime = {
            activeRuleId: null,
            previousStatus: null,
            lastAppliedStatus: null,
        };
        this.api.Data.delete("runtime");
        this.updatePanelStatus();
    }

    scheduleNextCheck() {
        clearTimeout(this.timer);
        if (!this.started) return;

        const now = Date.now();
        const delay = 60_000 - (now % 60_000) + 250;
        this.timer = setTimeout(() => {
            void this.evaluate("Scheduled check");
            this.scheduleNextCheck();
        }, delay);
    }

    async evaluate(reason = "Scheduled check") {
        if (!this.started || !this.statusStore || !this.statusUpdater) return;

        if (this.evaluating) {
            this.evaluationPending = true;
            return;
        }

        this.evaluating = true;
        try {
            do {
                this.evaluationPending = false;
                await this.evaluateOnce(reason);
            } while (this.evaluationPending && this.started);
        } catch (error) {
            this.api.Logger.error("Schedule evaluation failed.", error);
        } finally {
            this.evaluating = false;
            this.updatePanelStatus();
        }
    }

    async evaluateOnce(reason) {
        const rule = this.getActiveRule(new Date());

        if (!rule) {
            if (this.runtime.activeRuleId) {
                await this.finishActiveSchedule("Schedule ended");
            }
            return;
        }

        const currentStatus = this.getCurrentStatus();
        if (!this.isStatus(currentStatus)) {
            this.api.Logger.warn("Discord's current status is not ready; will retry.");
            return;
        }

        const enteringWindow = !this.runtime.activeRuleId;
        const changingRule = this.runtime.activeRuleId !== rule.id;

        if (enteringWindow) {
            this.runtime.previousStatus = currentStatus;
        }

        if (changingRule) {
            this.runtime.activeRuleId = rule.id;
            this.saveRuntime();
        }

        const shouldApply =
            currentStatus !== rule.status &&
            (enteringWindow || changingRule || this.settings.enforceDuringWindow);

        if (!shouldApply) {
            if (currentStatus === rule.status && this.runtime.lastAppliedStatus !== rule.status) {
                this.runtime.lastAppliedStatus = rule.status;
                this.saveRuntime();
            }
            return;
        }

        const updated = await this.setStatus(rule.status);
        if (!updated) return;

        this.runtime.lastAppliedStatus = rule.status;
        this.saveRuntime();
        this.notify(`${rule.name}: ${this.statusLabel(rule.status)}`, reason);
    }

    async finishActiveSchedule(reason) {
        const currentStatus = this.getCurrentStatus();
        const pluginStillOwnsStatus =
            this.isStatus(currentStatus) &&
            this.isStatus(this.runtime.lastAppliedStatus) &&
            currentStatus === this.runtime.lastAppliedStatus;

        let target = null;
        if (pluginStillOwnsStatus) {
            if (this.settings.restoreStrategy === "previous") {
                target = this.runtime.previousStatus;
            } else if (this.settings.restoreStrategy === "online") {
                target = "online";
            }
        }

        if (this.isStatus(target) && target !== currentStatus) {
            const updated = await this.setStatus(target);
            if (!updated) return;
            this.notify(`${reason}: ${this.statusLabel(target)}`);
        }

        this.clearRuntime();
    }

    getCurrentStatus() {
        return this.statusStore?.settings?.status?.status?.value ?? null;
    }

    async setStatus(status) {
        try {
            await Promise.resolve(
                this.statusUpdater.updateAsync(
                    "status",
                    (statusSetting) => {
                        statusSetting.status.value = status;
                    },
                    0,
                ),
            );
            return true;
        } catch (error) {
            this.api.Logger.error(`Could not change status to ${status}.`, error);
            this.api.UI.showToast("ScheduledStatus could not change your Discord status.", {
                type: "error",
            });
            return false;
        }
    }

    getActiveRule(date) {
        return this.settings.rules.find((rule) => rule.enabled && this.isRuleActive(rule, date)) || null;
    }

    isRuleActive(rule, date) {
        if (!rule.days.length) return false;

        const minute = date.getHours() * 60 + date.getMinutes();
        const start = this.timeToMinutes(rule.start);
        const end = this.timeToMinutes(rule.end);
        const today = date.getDay();

        if (start === end) {
            return rule.days.includes(today);
        }

        if (start < end) {
            return rule.days.includes(today) && minute >= start && minute < end;
        }

        if (minute >= start) {
            return rule.days.includes(today);
        }

        const yesterday = (today + 6) % 7;
        return minute < end && rule.days.includes(yesterday);
    }

    isTime(value) {
        if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return false;
        const [hours, minutes] = value.split(":").map(Number);
        return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
    }

    timeToMinutes(value) {
        const [hours, minutes] = value.split(":").map(Number);
        return hours * 60 + minutes;
    }

    timeToDisplay(value) {
        const minutes = this.timeToMinutes(value);
        const hours24 = Math.floor(minutes / 60);
        const hours12 = hours24 % 12 || 12;
        const suffix = hours24 >= 12 ? "PM" : "AM";
        return `${String(hours12).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")} ${suffix}`;
    }

    parseTimeInput(value) {
        const normalized = String(value || "").trim().toUpperCase();

        const twentyFourHour = normalized.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
        if (twentyFourHour) return `${twentyFourHour[1]}:${twentyFourHour[2]}`;

        const twelveHour = normalized.match(/^(\d{1,2}):([0-5]\d)\s*(AM|PM)$/);
        if (!twelveHour) return null;

        const hour = Number(twelveHour[1]);
        if (hour < 1 || hour > 12) return null;

        let hours24 = hour % 12;
        if (twelveHour[3] === "PM") hours24 += 12;
        return `${String(hours24).padStart(2, "0")}:${twelveHour[2]}`;
    }

    isStatus(value) {
        return Object.hasOwn(ScheduledStatus.STATUS_LABELS, value);
    }

    statusLabel(status) {
        return ScheduledStatus.STATUS_LABELS[status] || status;
    }

    createId() {
        if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
        return `schedule-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }

    notify(message, detail = "") {
        if (!this.settings.showNotifications) return;
        this.api.UI.showToast(detail ? `${message} (${detail})` : message, {type: "info"});
    }

    getSettingsPanel() {
        const root = document.createElement("div");
        root.className = "scheduled-status-settings";

        const style = document.createElement("style");
        style.textContent = `
            .scheduled-status-settings {
                --scheduled-status-surface: var(
                    --background-base-lower,
                    var(--background-secondary, #2b2d31)
                );
                --scheduled-status-control: var(
                    --background-base-lowest,
                    var(--input-background, var(--background-tertiary, #1e1f22))
                );
                --scheduled-status-border: var(
                    --border-subtle,
                    rgba(0, 0, 0, 0.35)
                );
                color: var(--text-normal);
                font-family: var(--font-primary, inherit);
                font-size: 14px;
                line-height: 20px;
                padding: 4px 0 24px;
            }
            .scheduled-status-settings * { box-sizing: border-box; }
            .scheduled-status-note {
                color: var(--text-muted);
                font-size: 14px;
                line-height: 20px;
                margin: 0 0 16px;
            }
            .scheduled-status-summary {
                background: var(--scheduled-status-surface);
                border: 1px solid var(--scheduled-status-border);
                border-radius: 8px;
                box-shadow: 0 1px 3px rgba(0, 0, 0, 0.18);
                margin: 16px 0;
                padding: 12px 16px;
            }
            .scheduled-status-options {
                border-bottom: 1px solid var(--scheduled-status-border);
                display: grid;
                gap: 12px;
                margin-bottom: 16px;
                padding-bottom: 16px;
            }
            .scheduled-status-option {
                align-items: center;
                display: flex;
                gap: 16px;
                justify-content: space-between;
            }
            .scheduled-status-option label { font-size: 16px; font-weight: 600; line-height: 20px; }
            .scheduled-status-option small {
                color: var(--text-muted);
                display: block;
                font-size: 14px;
                line-height: 20px;
                margin-top: 4px;
            }
            .scheduled-status-rules { display: grid; gap: 16px; }
            .scheduled-status-card {
                background: var(--scheduled-status-surface);
                border: 1px solid var(--scheduled-status-border);
                border-radius: 8px;
                box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
                padding: 16px;
            }
            .scheduled-status-card.is-disabled { opacity: 0.62; }
            .scheduled-status-card-header {
                align-items: center;
                display: flex;
                gap: 12px;
                margin-bottom: 16px;
            }
            .scheduled-status-card-header input[type="text"] { flex: 1; font-weight: 500; }
            .scheduled-status-grid {
                display: grid;
                gap: 16px;
                grid-template-columns: repeat(3, minmax(0, 1fr));
            }
            .scheduled-status-field { display: grid; gap: 8px; }
            .scheduled-status-field > label {
                color: var(--text-muted);
                font-size: 12px;
                font-weight: 700;
                line-height: 16px;
                text-transform: uppercase;
            }
            .scheduled-status-settings input[type="text"],
            .scheduled-status-settings input[type="time"],
            .scheduled-status-settings select {
                background: var(--scheduled-status-control);
                border: 1px solid var(--scheduled-status-border);
                border-radius: 4px;
                color: var(--text-normal);
                font-family: inherit;
                font-size: 14px;
                line-height: 20px;
                min-height: 40px;
                padding: 8px 10px;
            }
            .scheduled-status-settings input[type="text"]:focus,
            .scheduled-status-settings input[type="time"]:focus,
            .scheduled-status-settings select:focus {
                border-color: var(--brand-experiment, var(--brand-500, #5865f2));
                outline: none;
            }
            .scheduled-status-settings input[type="time"]::-webkit-calendar-picker-indicator {
                display: none;
            }
            .scheduled-status-settings input[type="checkbox"] {
                height: 16px;
                margin: 0;
                width: 16px;
            }
            .scheduled-status-days { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
            .scheduled-status-settings button {
                background: var(--button-secondary-background, var(--background-modifier-selected));
                border: 0;
                border-radius: 4px;
                color: var(--button-secondary-text, var(--text-normal));
                cursor: pointer;
                font-family: inherit;
                font-size: 14px;
                font-weight: 500;
                line-height: 16px;
                min-height: 32px;
                padding: 8px 12px;
            }
            .scheduled-status-settings button:hover { filter: brightness(1.12); }
            .scheduled-status-settings button:disabled { cursor: default; opacity: 0.45; }
            .scheduled-status-day { height: 32px; min-width: 36px; padding: 8px !important; }
            .scheduled-status-day.is-selected {
                background: var(--brand-experiment, var(--brand-500)) !important;
                color: white !important;
            }
            .scheduled-status-actions {
                display: flex;
                flex-wrap: wrap;
                gap: 8px;
                justify-content: flex-end;
                margin-top: 16px;
            }
            .scheduled-status-danger { color: var(--status-danger, #f23f42) !important; }
            .scheduled-status-footer { display: flex; gap: 8px; margin-top: 20px; }
            .scheduled-status-primary {
                background: var(--brand-experiment, var(--brand-500)) !important;
                color: white !important;
                font-weight: 600 !important;
            }
            @media (max-width: 620px) {
                .scheduled-status-grid { grid-template-columns: 1fr; }
                .scheduled-status-option { align-items: flex-start; flex-direction: column; }
            }
        `;
        root.appendChild(style);

        const content = document.createElement("div");
        root.appendChild(content);

        const render = () => {
            content.replaceChildren();

            content.appendChild(
                this.element(
                    "p",
                    "scheduled-status-note",
                    "Times use your computer's local time. For overnight schedules, the selected day is the day the window starts. If enabled schedules overlap, higher ones take priority.",
                ),
            );

            const summary = this.element("div", "scheduled-status-summary");
            this.panelStatusNode = summary;
            content.appendChild(summary);
            this.updatePanelStatus();

            const options = this.element("div", "scheduled-status-options");
            options.appendChild(
                this.checkboxOption(
                    "Keep the scheduled status enforced",
                    "Reapply it if Discord or another device changes it during the window.",
                    this.settings.enforceDuringWindow,
                    (checked) => {
                        this.settings.enforceDuringWindow = checked;
                        this.settingsChanged();
                    },
                ),
            );

            const restoreRow = this.element("div", "scheduled-status-option");
            const restoreCopy = this.element("div");
            restoreCopy.appendChild(this.element("label", "", "After a schedule ends"));
            restoreCopy.appendChild(
                this.element("small", "", "A manual change is never overwritten when the plugin no longer owns the status."),
            );
            const restoreSelect = document.createElement("select");
            [
                ["previous", "Restore previous status"],
                ["online", "Set Online"],
                ["leave", "Leave scheduled status"],
            ].forEach(([value, label]) => {
                const option = new Option(label, value, value === this.settings.restoreStrategy, value === this.settings.restoreStrategy);
                restoreSelect.add(option);
            });
            restoreSelect.addEventListener("change", () => {
                this.settings.restoreStrategy = restoreSelect.value;
                this.settingsChanged();
            });
            restoreRow.append(restoreCopy, restoreSelect);
            options.appendChild(restoreRow);

            options.appendChild(
                this.checkboxOption(
                    "Restore when the plugin is disabled",
                    "End the active schedule cleanly when you turn the plugin off.",
                    this.settings.restoreOnStop,
                    (checked) => {
                        this.settings.restoreOnStop = checked;
                        this.settingsChanged(false);
                    },
                ),
            );
            options.appendChild(
                this.checkboxOption(
                    "Show status-change notifications",
                    "Show a small toast when the plugin changes your status.",
                    this.settings.showNotifications,
                    (checked) => {
                        this.settings.showNotifications = checked;
                        this.settingsChanged(false);
                    },
                ),
            );
            content.appendChild(options);

            const rules = this.element("div", "scheduled-status-rules");
            this.settings.rules.forEach((rule, index) => {
                rules.appendChild(this.buildRuleCard(rule, index, render));
            });

            if (!this.settings.rules.length) {
                rules.appendChild(
                    this.element("p", "scheduled-status-note", "No schedules yet. Add one below."),
                );
            }
            content.appendChild(rules);

            const footer = this.element("div", "scheduled-status-footer");
            const addButton = this.element("button", "scheduled-status-primary", "Add schedule");
            addButton.type = "button";
            addButton.addEventListener("click", () => {
                this.settings.rules.push({
                    id: this.createId(),
                    name: `Schedule ${this.settings.rules.length + 1}`,
                    status: "idle",
                    start: "23:30",
                    end: "08:00",
                    days: [0, 1, 2, 3, 4, 5, 6],
                    enabled: true,
                });
                this.settingsChanged();
                render();
            });

            const checkButton = this.element("button", "", "Check now");
            checkButton.type = "button";
            checkButton.addEventListener("click", () => {
                void this.evaluate("Manual check");
            });
            footer.append(addButton, checkButton);
            content.appendChild(footer);
        };

        render();
        return root;
    }

    buildRuleCard(rule, index, render) {
        const card = this.element(
            "div",
            `scheduled-status-card${rule.enabled ? "" : " is-disabled"}`,
        );
        const header = this.element("div", "scheduled-status-card-header");

        const enabled = document.createElement("input");
        enabled.type = "checkbox";
        enabled.checked = rule.enabled;
        enabled.title = "Enable schedule";
        enabled.setAttribute("aria-label", "Enable schedule");
        enabled.addEventListener("change", () => {
            rule.enabled = enabled.checked;
            this.settingsChanged();
            render();
        });

        const name = document.createElement("input");
        name.type = "text";
        name.value = rule.name;
        name.maxLength = 80;
        name.setAttribute("aria-label", "Schedule name");
        name.addEventListener("change", () => {
            rule.name = name.value.trim() || `Schedule ${index + 1}`;
            this.settingsChanged(false);
            name.value = rule.name;
        });
        header.append(enabled, name);
        card.appendChild(header);

        const grid = this.element("div", "scheduled-status-grid");
        grid.appendChild(
            this.selectField(
                "Status",
                rule.status,
                Object.entries(ScheduledStatus.STATUS_LABELS),
                (value) => {
                    rule.status = value;
                    this.settingsChanged();
                },
            ),
        );
        grid.appendChild(
            this.timeField("Start", rule.start, (value) => {
                rule.start = value;
                this.settingsChanged();
            }),
        );
        grid.appendChild(
            this.timeField("End", rule.end, (value) => {
                rule.end = value;
                this.settingsChanged();
            }),
        );
        card.appendChild(grid);

        const days = this.element("div", "scheduled-status-days");
        ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].forEach((label, day) => {
            const selected = rule.days.includes(day);
            const button = this.element(
                "button",
                `scheduled-status-day${selected ? " is-selected" : ""}`,
                label,
            );
            button.type = "button";
            button.setAttribute("aria-pressed", String(selected));
            button.addEventListener("click", () => {
                rule.days = selected
                    ? rule.days.filter((selectedDay) => selectedDay !== day)
                    : [...rule.days, day].sort();
                this.settingsChanged();
                render();
            });
            days.appendChild(button);
        });
        card.appendChild(days);

        const actions = this.element("div", "scheduled-status-actions");
        const up = this.element("button", "", "Move up");
        up.type = "button";
        up.disabled = index === 0;
        up.addEventListener("click", () => {
            [this.settings.rules[index - 1], this.settings.rules[index]] = [
                this.settings.rules[index],
                this.settings.rules[index - 1],
            ];
            this.settingsChanged();
            render();
        });

        const down = this.element("button", "", "Move down");
        down.type = "button";
        down.disabled = index === this.settings.rules.length - 1;
        down.addEventListener("click", () => {
            [this.settings.rules[index + 1], this.settings.rules[index]] = [
                this.settings.rules[index],
                this.settings.rules[index + 1],
            ];
            this.settingsChanged();
            render();
        });

        const remove = this.element("button", "scheduled-status-danger", "Delete");
        remove.type = "button";
        remove.addEventListener("click", () => {
            this.settings.rules.splice(index, 1);
            this.settingsChanged();
            render();
        });
        actions.append(up, down, remove);
        card.appendChild(actions);
        return card;
    }

    checkboxOption(title, note, checked, onChange) {
        const row = this.element("div", "scheduled-status-option");
        const copy = this.element("div");
        copy.appendChild(this.element("label", "", title));
        copy.appendChild(this.element("small", "", note));

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = checked;
        checkbox.setAttribute("aria-label", title);
        checkbox.addEventListener("change", () => onChange(checkbox.checked));
        row.append(copy, checkbox);
        return row;
    }

    selectField(label, currentValue, options, onChange) {
        const field = this.element("div", "scheduled-status-field");
        field.appendChild(this.element("label", "", label));
        const select = document.createElement("select");
        options.forEach(([value, optionLabel]) => {
            select.add(new Option(optionLabel, value, value === currentValue, value === currentValue));
        });
        select.addEventListener("change", () => onChange(select.value));
        field.appendChild(select);
        return field;
    }

    timeField(label, currentValue, onChange) {
        const field = this.element("div", "scheduled-status-field");
        field.appendChild(this.element("label", "", label));
        const input = document.createElement("input");
        input.type = "time";
        input.setAttribute("aria-label", `${label} time`);
        input.value = currentValue;
        input.addEventListener("change", () => {
            if (this.isTime(input.value)) onChange(input.value);
        });
        field.appendChild(input);
        return field;
    }

    element(tag, className = "", text = "") {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text) element.textContent = text;
        return element;
    }

    settingsChanged(evaluateNow = true) {
        this.saveSettings();
        this.updatePanelStatus();
        if (evaluateNow) void this.evaluate("Settings changed");
    }

    updatePanelStatus() {
        if (!this.panelStatusNode) return;

        const active = this.getActiveRule(new Date());
        const current = this.getCurrentStatus();
        if (active) {
            this.panelStatusNode.textContent = `Active now: ${active.name} → ${this.statusLabel(active.status)}. Discord setting: ${this.isStatus(current) ? this.statusLabel(current) : "loading…"}.`;
        } else {
            this.panelStatusNode.textContent = `No schedule is active right now. Discord setting: ${this.isStatus(current) ? this.statusLabel(current) : "loading…"}.`;
        }
    }
};
