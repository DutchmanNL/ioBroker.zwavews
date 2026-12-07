'use strict';

const utils = require('./utils');

/** Sekunden, die das Anlernen offen bleibt, bevor der Adapter es selbst beendet. */
const INCLUSION_TIME = 240;

/** InclusionState.Including aus zwave-js (Idle 0, Including 1, Excluding 2, Busy 3, SmartStart 4). */
const INCLUSION_STATE_INCLUDING = 1;

/** InclusionStrategy.Default aus zwave-js: S2, wenn das Gerät es kann, sonst S0 oder unverschlüsselt. */
const INCLUSION_STRATEGY_DEFAULT = 0;

/** Namen der SecurityClass-Werte aus zwave-js (für die Meldungen). */
const SECURITY_CLASS_NAMES = {
    0: 'S2_Unauthenticated',
    1: 'S2_Authenticated',
    2: 'S2_AccessControl',
    7: 'S0_Legacy',
};

/**
 * Anlernen neuer Geräte (Inclusion) über die States
 * info.inclusion (Schalter), info.inclusion_timeout (Restsekunden),
 * info.inclusion_pin (PIN für S2) und info.inclusion_message (letzte Meldung zum Anlernen).
 *
 * Der tatsächliche Zustand kommt immer von Z-Wave JS (inclusionState aus start_listening und
 * den Events); der Schalter wird erst bestätigt (ack), wenn Z-Wave JS das Öffnen bzw. Schließen meldet.
 * Ein vom Adapter geöffnetes Anlernen schließt der Adapter nach INCLUSION_TIME Sekunden selbst,
 * weil Z-Wave JS dafür keine eigene Zeitgrenze hat.
 * S2: Der Adapter gewährt die vom Gerät angefragten Sicherheitsklassen; die 5-stellige PIN
 * wird in info.inclusion_pin geschrieben.
 */
class InclusionController {
    /**
     * Erstellt eine neue InclusionController-Instanz.
     *
     * @param {object}       adapter Die ioBroker-Adapter-Instanz
     * @param {() => number} [now]   Uhr in Millisekunden (für Tests austauschbar)
     */
    constructor(adapter, now = Date.now) {
        this.adapter = adapter;
        this.now = now;
        // letzter von Z-Wave JS gemeldeter Zustand (null = noch unbekannt)
        this.open = null;
        // true, sobald der Startzustand aus start_listening vorliegt; false nach Verbindungsverlust
        this.connected = false;
        // Zeitpunkt (ms), zu dem der Adapter das Anlernen schließt; 0 = kein eigenes Ende
        this.endTime = 0;
        // Intervall des Sekunden-Countdowns, solange ein selbst geöffnetes Anlernen läuft
        this.countdownTimer = null;
        // true nach allTimerClear(): kein neuer Countdown mehr
        this.unloaded = false;
        // offene Anfragen: messageId -> Art (begin, stop, grant, pin)
        this.pending = new Map();
        // true, solange Z-Wave JS auf die PIN wartet
        this.pinRequested = false;
        // in dieser Verbindung beigetretene Knoten (nur für sie gibt es Interview-Meldungen)
        this.joinedNodes = new Set();
    }

    /**
     * Übernimmt den Startzustand aus dem Ergebnis von start_listening (nach jedem Verbinden).
     *
     * @param {object} state result.state von start_listening
     */
    async onStartState(state) {
        this.connected = true;
        const inclusionState = state && state.controller ? state.controller.inclusionState : undefined;
        if (typeof inclusionState === 'number') {
            await this.setIncluding(inclusionState === INCLUSION_STATE_INCLUDING);
        }
    }

    /**
     * Wertet ein Event von Z-Wave JS aus, soweit es das Anlernen betrifft.
     *
     * @param {object} event Das Event (messageObj.event)
     */
    async onEvent(event) {
        if (!event || typeof event !== 'object') {
            return;
        }
        switch (event.event) {
            case 'inclusion state changed':
                if (typeof event.state === 'number') {
                    await this.setIncluding(event.state === INCLUSION_STATE_INCLUDING);
                }
                break;
            case 'inclusion started':
                await this.setIncluding(true);
                break;
            case 'inclusion stopped':
                await this.setIncluding(false);
                break;
            case 'inclusion failed':
                await this.setIncluding(false);
                await this.setMessage('Inclusion failed: reported by Z-Wave JS');
                break;
            case 'inclusion aborted':
                this.pinRequested = false;
                await this.setMessage('Inclusion aborted');
                break;
            case 'grant security classes':
                await this.grantSecurityClasses(event.requested);
                break;
            case 'validate dsk and enter pin':
                this.pinRequested = true;
                await this.setMessage(`PIN required: enter the 5 digits missing from DSK _____${event.dsk || ''}`);
                break;
            case 'node added':
                await this.onNodeAdded(event);
                break;
            case 'interview started':
            case 'interview completed':
            case 'interview failed':
                await this.onInterview(event);
                break;
            default:
                break;
        }
    }

    /**
     * Wertet ein Ergebnis (type "result") aus, wenn es zu einer eigenen Anfrage gehört.
     *
     * @param {object} message Die Ergebnis-Nachricht von Z-Wave JS
     * @returns {Promise<boolean>} true, wenn das Ergebnis zu einer eigenen Anfrage gehörte
     */
    async onResult(message) {
        const kind = message && message.messageId ? this.pending.get(message.messageId) : undefined;
        if (!kind) {
            return false;
        }
        this.pending.delete(message.messageId);
        const ok = message.success === true;
        const reason = ok ? '' : message.zwaveErrorMessage || message.message || message.errorCode || 'unknown error';
        const done = ok && !!message.result && message.result.success === true;

        switch (kind) {
            case 'begin':
                if (done) {
                    await this.setIncluding(true, true);
                } else {
                    await this.onRequestFailed(ok ? 'Z-Wave JS did not start inclusion (controller busy)' : reason);
                }
                break;
            case 'stop':
                if (ok) {
                    // false heißt: es lief kein Anlernen (mehr)
                    await this.setIncluding(false);
                } else {
                    await this.onRequestFailed(reason);
                }
                break;
            default:
                // grant, pin
                if (!ok) {
                    await this.setMessage(`Inclusion failed: ${reason}`);
                }
                break;
        }
        return true;
    }

    /**
     * Ein Schreiben (ack=false) auf info.inclusion: true öffnet, false schließt das Anlernen.
     *
     * @param {ioBroker.StateValue} val Gewünschter Zustand
     */
    async onInclusionWrite(val) {
        const open = val === true || val === 'true' || val === 1;
        if (open) {
            if (this.open === true) {
                // läuft schon (auch wenn es außerhalb des Adapters geöffnet wurde)
                await this.adapter.setStateAsync('info.inclusion', true, true);
                return;
            }
            if (this.hasPending('begin')) {
                return;
            }
            const allowed = await this.adapter.getStateAsync('info.sendMessageAllowed');
            if (!allowed || allowed.val !== true) {
                await this.onRequestFailed('sending to Z-Wave JS is switched off (info.sendMessageAllowed)');
                return;
            }
            if (
                !this.send('begin', 'controller.begin_inclusion', {
                    options: { strategy: INCLUSION_STRATEGY_DEFAULT },
                })
            ) {
                await this.onRequestFailed('no connection to Z-Wave JS');
            }
            return;
        }

        if (this.open !== true && !this.hasPending('begin')) {
            await this.adapter.setStateAsync('info.inclusion', false, true);
            return;
        }
        // Schließen wird nie durch info.sendMessageAllowed blockiert
        if (!this.send('stop', 'controller.stop_inclusion')) {
            await this.onRequestFailed('no connection to Z-Wave JS');
        }
    }

    /**
     * Ein Schreiben (ack=false) auf info.inclusion_pin: die 5-stellige PIN für S2.
     * Die PIN bleibt nicht im State stehen.
     *
     * @param {ioBroker.StateValue} val Die PIN
     */
    async onPinWrite(val) {
        const pin = val === null || val === undefined ? '' : String(val).trim();
        await this.adapter.setStateAsync('info.inclusion_pin', '', true);
        if (pin === '') {
            return;
        }
        if (!this.pinRequested) {
            await this.setMessage('PIN rejected: no PIN requested');
            return;
        }
        if (!/^\d{5}$/.test(pin)) {
            await this.setMessage('PIN rejected: 5 digits required');
            return;
        }
        if (!this.send('pin', 'controller.validate_dsk_and_enter_pin', { pin })) {
            await this.setMessage('Inclusion failed: no connection to Z-Wave JS');
            return;
        }
        this.pinRequested = false;
        await this.setMessage('PIN sent');
    }

    /**
     * Z-Wave JS ist nicht (mehr) erreichbar oder der Adapter startet bzw. stoppt: Das Anlernen wird
     * als geschlossen gemeldet, bis Z-Wave JS mit start_listening wieder den echten Zustand liefert.
     * Eine Meldung gibt es nur, wenn das Anlernen bis dahin offen war.
     * Läuft im selben Mutex wie messageParse (siehe closeInclusion in main.js).
     *
     * @param {string} reason Grund, z.B. "connection to Z-Wave JS lost"
     */
    async close(reason) {
        this.connected = false;
        this.pending.clear();
        this.pinRequested = false;
        this.joinedNodes.clear();
        this.stopCountdown();
        this.endTime = 0;
        const state = await this.adapter.getStateAsync('info.inclusion');
        const wasOpen = this.open === true || !!(state && state.val === true);
        this.open = false;
        if (!state || state.val !== false || state.ack !== true) {
            await this.adapter.setStateAsync('info.inclusion', false, true);
        }
        await this.adapter.setStateChangedAsync('info.inclusion_timeout', 0, true);
        if (wasOpen) {
            await this.setMessage(`Inclusion closed: ${reason}`);
        }
    }

    /**
     * Beim Entladen des Adapters: ein selbst geöffnetes Anlernen bei Z-Wave JS beenden
     * (sonst bliebe das Netz ohne Countdown offen). Ohne Verbindung geschieht nichts.
     */
    stopOnUnload() {
        if (this.open === true && this.endTime > 0) {
            this.send('stop', 'controller.stop_inclusion');
        }
    }

    /**
     * Übernimmt den von Z-Wave JS gemeldeten Zustand in Schalter, Countdown und Meldung.
     *
     * @param {boolean} open  true, wenn Z-Wave JS neue Geräte annimmt
     * @param {boolean} [own] true, wenn das Öffnen vom Adapter angefragt wurde (dann mit Countdown)
     */
    async setIncluding(open, own = this.hasPending('begin')) {
        const wasOpen = this.open === true;
        this.open = open;
        await this.adapter.setStateChangedAsync('info.inclusion', open, true);

        if (open) {
            if (wasOpen) {
                return;
            }
            if (own && !this.unloaded) {
                this.endTime = this.now() + INCLUSION_TIME * 1000;
                this.startCountdown();
                await this.adapter.setStateChangedAsync('info.inclusion_timeout', INCLUSION_TIME, true);
                await this.setMessage(`Inclusion open for ${INCLUSION_TIME} seconds`);
            } else {
                await this.adapter.setStateChangedAsync('info.inclusion_timeout', 0, true);
                await this.setMessage('Inclusion open');
            }
            return;
        }

        this.stopCountdown();
        this.endTime = 0;
        await this.adapter.setStateChangedAsync('info.inclusion_timeout', 0, true);
        if (wasOpen) {
            await this.setMessage('Inclusion closed');
        }
    }

    /**
     * Gewährt die vom Gerät angefragten Sicherheitsklassen (wie die Voreinstellung in Z-Wave JS UI).
     *
     * @param {{securityClasses?: number[]}} requested Die Anfrage aus "grant security classes"
     */
    async grantSecurityClasses(requested) {
        const securityClasses = requested && Array.isArray(requested.securityClasses) ? requested.securityClasses : [];
        const sent = this.send('grant', 'controller.grant_security_classes', {
            inclusionGrant: { securityClasses, clientSideAuth: false },
        });
        if (!sent) {
            await this.setMessage('Inclusion failed: no connection to Z-Wave JS');
            return;
        }
        const names = securityClasses.map(c => SECURITY_CLASS_NAMES[c] || String(c));
        await this.setMessage(`Security classes granted: ${names.length ? names.join(', ') : 'none'}`);
    }

    /**
     * Meldet einen neu beigetretenen Knoten. Seine Objekte legt das "ready"-Event nach dem Interview an.
     *
     * @param {{node?: {nodeId?: number}, result?: {lowSecurity?: boolean}}} event Das Event "node added"
     */
    async onNodeAdded(event) {
        const nodeId = event.node ? event.node.nodeId : undefined;
        if (typeof nodeId !== 'number') {
            return;
        }
        this.pinRequested = false;
        this.joinedNodes.add(nodeId);
        const lowSecurity = !!(event.result && event.result.lowSecurity);
        await this.setMessage(
            `Device ${utils.formatNodeId(nodeId)} joined${lowSecurity ? ', but security bootstrapping failed' : ''}`,
        );
    }

    /**
     * Meldet das Interview von Knoten, die in dieser Verbindung beigetreten sind.
     *
     * @param {{event: string, nodeId?: number, args?: {isFinal?: boolean}}} event Das Interview-Event
     */
    async onInterview(event) {
        if (typeof event.nodeId !== 'number' || !this.joinedNodes.has(event.nodeId)) {
            return;
        }
        const node = utils.formatNodeId(event.nodeId);
        if (event.event === 'interview started') {
            await this.setMessage(`Interview started: ${node}`);
        } else if (event.event === 'interview completed') {
            this.joinedNodes.delete(event.nodeId);
            await this.setMessage(`Interview completed: ${node}`);
        } else if (!(event.args && event.args.isFinal === false)) {
            // ein nicht endgültiger Fehlschlag wird von Z-Wave JS wiederholt
            await this.setMessage(`Interview failed: ${node}`);
        }
    }

    /**
     * Die Anfrage zum Öffnen/Schließen kam nicht bei Z-Wave JS an oder wurde abgelehnt:
     * Schalter auf den letzten von Z-Wave JS gemeldeten Zustand zurücksetzen (ack) und den Grund melden.
     *
     * @param {string} reason Grund, z.B. "no connection to Z-Wave JS"
     */
    async onRequestFailed(reason) {
        await this.adapter.setStateAsync('info.inclusion', this.open === true, true);
        await this.setMessage(`Inclusion failed: ${reason}`);
    }

    /**
     * Sendet einen Befehl an Z-Wave JS, aber nur über eine offene Verbindung
     * (nie in den Puffer des WebsocketControllers, der erst nach dem Wiederverbinden sendet).
     *
     * @param {string} kind    Art der Anfrage (begin, stop, grant, pin)
     * @param {string} command Der Befehl, z.B. "controller.begin_inclusion"
     * @param {object} [args]  Weitere Felder des Befehls
     * @returns {boolean} true, wenn gesendet
     */
    send(kind, command, args = {}) {
        const ws = this.adapter.websocketController;
        if (!this.connected || !ws || !ws.isConnected()) {
            return false;
        }
        const messageId = utils.genMessageId();
        this.pending.set(messageId, kind);
        ws.send(JSON.stringify({ messageId, command, ...args }));
        return true;
    }

    /**
     * @param {string} kind Art der Anfrage
     * @returns {boolean} true, wenn eine Anfrage dieser Art noch auf ihr Ergebnis wartet
     */
    hasPending(kind) {
        for (const value of this.pending.values()) {
            if (value === kind) {
                return true;
            }
        }
        return false;
    }

    /**
     * Schreibt die Restsekunden; bei 0 beendet der Adapter das Anlernen.
     * Das Schließen selbst meldet Z-Wave JS anschließend über die Events.
     */
    async countdownTick() {
        const remaining = Math.max(0, Math.ceil((this.endTime - this.now()) / 1000));
        if (remaining === 0) {
            this.stopCountdown();
            this.endTime = 0;
            this.send('stop', 'controller.stop_inclusion');
        }
        await this.adapter.setStateChangedAsync('info.inclusion_timeout', remaining, true);
    }

    /** Startet den Sekunden-Countdown (falls nicht schon aktiv und der Adapter nicht entladen wird). */
    startCountdown() {
        if (this.countdownTimer || this.unloaded) {
            return;
        }
        this.countdownTimer = setInterval(() => {
            this.countdownTick().catch(e => this.adapter.log.error(`inclusion countdown: ${e.message || e}`));
        }, 1000);
    }

    /** Stoppt den Sekunden-Countdown. */
    stopCountdown() {
        if (this.countdownTimer) {
            clearInterval(this.countdownTimer);
            this.countdownTimer = null;
        }
    }

    /**
     * Schreibt eine Meldung in info.inclusion_message und ins Log.
     *
     * @param {string} message Die Meldung
     */
    async setMessage(message) {
        this.adapter.log.info(message);
        await this.adapter.setStateAsync('info.inclusion_message', message, true);
    }

    /**
     * Stoppt alle Timer (beim Entladen des Adapters). Danach startet auch ein noch in der
     * messageParse-Warteschlange stehendes Event keinen neuen Countdown mehr.
     */
    allTimerClear() {
        this.unloaded = true;
        this.stopCountdown();
    }
}

module.exports = {
    InclusionController,
    INCLUSION_TIME,
};
