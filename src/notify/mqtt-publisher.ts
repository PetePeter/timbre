import { connect, type MqttClient } from 'mqtt';
import type { MqttConfig } from '../config/timbre-config.js';
import type { RecordEvent } from '../records/event-types.js';

const ALLOWED_EVENTS = new Set<RecordEvent['type']>([
  'call.started', 'call.answered', 'call.ended', 'call.outcome', 'call.transferred',
  'call.agent_reported', 'call.agent_question', 'conference.added', 'sms.received', 'sms.sent',
]);
/** Top-level segment holding one retained sample per live topic: `<prefix>/schema/<rest>` describes `<prefix>/<rest>`. */
const SCHEMA_SEGMENT = 'schema';
const CONNECTION_FAILURE_LOG_INTERVAL_MS = 60_000;

export interface MqttPhone { id: string; name: string }
type CallState = 'idle' | 'ringing' | 'dialing' | 'active';
/** One call on a phone; a phone can hold several (call waiting, a caller turned away busy). */
interface LineCall { state: CallState; number: string | null; since: number }
/** The phone's state is its most engaged live call. */
const STATE_RANK: Record<CallState, number> = { idle: 0, ringing: 1, dialing: 2, active: 3 };
/** A call still ringing or dialing after this long missed its end event (e.g. the answer failed) and no longer counts. */
const UNANSWERED_CALL_MAX_MS = 3 * 60_000;

/** Readable topic segment per phone: its slugged name, or its id when the name is blank or shared. */
function topicNames(phones: MqttPhone[]): Map<string, string> {
  const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const counts = new Map<string, number>();
  for (const p of phones) counts.set(slug(p.name), (counts.get(slug(p.name)) ?? 0) + 1);
  return new Map(phones.map((p) => {
    const s = slug(p.name);
    return [p.id, s && s !== SCHEMA_SEGMENT && counts.get(s) === 1 ? s : p.id];
  }));
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function eventNumber(details: Record<string, unknown>): string | null {
  return text(details.from) ?? text(details.to) ?? text(details.number);
}

/** Topic tail for an event type: `call.ended` → `call/ended`. */
function eventTopic(type: string): string {
  return type.replace('.', '/');
}

/** The JSON body of an event message; samples on the schema topics use the same builder. */
function eventPayload(phoneId: string, event: Pick<RecordEvent, 'interactionId' | 'type' | 'occurredAt' | 'details'>, number: string | null) {
  const details = event.details;
  return {
    phoneId,
    interactionId: event.interactionId,
    type: event.type,
    occurredAt: event.occurredAt,
    untrusted: true,
    contact: text(details.contact),
    number: eventNumber(details) ?? number,
    direction: text(details.direction),
    details,
  };
}

export class MqttPublisher {
  private client: MqttClient | null = null;
  private configKey: string | null = null;
  private topicPrefix = '';
  private phoneTopics = new Map<string, string>();
  private readonly lines = new Map<string, Map<string, LineCall>>();
  /** Retained state and schema topics of renamed or removed phones (or an old prefix), cleared once connected. */
  private readonly staleRetainedTopics = new Set<string>();
  private lastConnectionFailureAt: number | null = null;
  private connectionFailureActive = false;

  constructor(private readonly log: (message: string) => void, private readonly now: () => number = Date.now) {}

  configure(config: MqttConfig, phones: MqttPhone[] = []): void {
    const previousRetainedTopics = this.topicPrefix ? this.currentRetainedTopics() : [];
    this.phoneTopics = topicNames(phones);
    const key = JSON.stringify(config);
    if (key !== this.configKey) {
      this.configKey = key;
      this.closeClient();
      this.topicPrefix = config.enabled ? config.topicPrefix : '';
      this.lastConnectionFailureAt = null;
      this.connectionFailureActive = false;
      if (config.enabled) this.connect(config);
    }
    const current = new Set(this.topicPrefix ? this.currentRetainedTopics() : []);
    for (const topic of previousRetainedTopics) if (!current.has(topic)) this.staleRetainedTopics.add(topic);
    if (this.client?.connected) this.publishCurrentState(this.client);
  }

  private connect(config: MqttConfig): void {
    try {
      const client = connect(config.url, {
        reconnectPeriod: 1000,
        // A refused login (e.g. credentials fixed on the broker later) must keep retrying, not leave MQTT down until restart.
        reconnectOnConnackError: true,
        will: { topic: this.statusTopic(), payload: Buffer.from('offline'), qos: 1, retain: true },
        ...(config.username ? { username: config.username } : {}),
        ...(config.password ? { password: config.password } : {}),
      });
      this.client = client;
      client.on('error', (error) => {
        if (this.client === client) this.logConnectionFailure(error);
      });
      client.on('connect', () => {
        if (this.client !== client) return;
        this.logConnectionRestored();
        this.publishCurrentState(client);
      });
    } catch (error) {
      this.logConnectionFailure(error);
    }
  }

  onRecordEvent(phoneId: string, event: RecordEvent): void {
    // Browser simulations are not real calls: keep them off the bus so automations never fire.
    if (event.test || !ALLOWED_EVENTS.has(event.type)) return;
    const before = this.lineState(phoneId);
    const lineNumber = this.lines.get(phoneId)?.get(event.interactionId)?.number ?? null;
    this.trackLine(phoneId, event);
    const state = this.lineState(phoneId);
    const client = this.client;
    if (!client || !this.topicPrefix) return;

    const payload = eventPayload(phoneId, event, lineNumber);
    this.publish(client, `${this.phoneBase(phoneId)}/${eventTopic(event.type)}`, JSON.stringify(payload), false);
    if (state !== before) this.publish(client, this.stateTopic(phoneId), state, true);
  }

  stop(): void {
    this.closeClient();
    this.configKey = null;
    this.topicPrefix = '';
    this.lastConnectionFailureAt = null;
    this.connectionFailureActive = false;
  }

  /** Records what a call event does to its own call on the phone. */
  private trackLine(phoneId: string, event: RecordEvent): void {
    const calls = this.lines.get(phoneId) ?? new Map<string, LineCall>();
    this.lines.set(phoneId, calls);
    const id = event.interactionId;
    switch (event.type) {
      case 'call.started':
        calls.set(id, { state: event.details.direction === 'outbound' ? 'dialing' : 'ringing', number: eventNumber(event.details), since: this.now() });
        break;
      case 'call.answered':
        calls.set(id, { state: 'active', number: calls.get(id)?.number ?? null, since: this.now() });
        break;
      case 'call.ended':
        calls.delete(id);
        break;
    }
  }

  /** The most engaged live call decides the phone's state; unanswered calls that never ended expire. */
  private lineState(phoneId: string): CallState {
    const calls = this.lines.get(phoneId);
    if (!calls) return 'idle';
    let state: CallState = 'idle';
    for (const [id, call] of calls) {
      if (call.state !== 'active' && this.now() - call.since > UNANSWERED_CALL_MAX_MS) { calls.delete(id); continue; }
      if (STATE_RANK[call.state] > STATE_RANK[state]) state = call.state;
    }
    return state;
  }

  private phoneBase(phoneId: string): string {
    return `${this.topicPrefix}/${this.phoneTopics.get(phoneId) ?? phoneId}`;
  }

  /** The schema twin of a live topic under the prefix. */
  private schemaTopic(liveTopic: string): string {
    return `${this.topicPrefix}/${SCHEMA_SEGMENT}${liveTopic.slice(this.topicPrefix.length)}`;
  }

  /**
   * One retained sample per live topic, keyed by its schema topic: subscribe to `<prefix>/schema/#` to see every topic
   * Timbre can publish and its payload shape, then drop `/schema` from a topic to listen to the real one.
   */
  private schemaMessages(): Map<string, string> {
    const messages = new Map<string, string>();
    messages.set(this.schemaTopic(this.statusTopic()), JSON.stringify({ example: true, retained: true, values: ['online', 'offline'] }));
    for (const phoneId of this.phoneTopics.keys()) {
      messages.set(this.schemaTopic(this.stateTopic(phoneId)), JSON.stringify({
        example: true, retained: true, values: ['idle', 'ringing', 'dialing', 'active'],
      }));
      for (const type of ALLOWED_EVENTS) {
        const sample = eventPayload(phoneId, {
          interactionId: 'example-interaction',
          type,
          occurredAt: '2026-01-01T00:00:00.000Z',
          details: { contact: 'Example Contact', number: '+61400000000', direction: type === 'sms.sent' ? 'outbound' : 'inbound' },
        }, null);
        messages.set(this.schemaTopic(`${this.phoneBase(phoneId)}/${eventTopic(type)}`), JSON.stringify({ example: true, retained: false, ...sample }));
      }
    }
    return messages;
  }

  private stateTopic(phoneId: string): string {
    return `${this.phoneBase(phoneId)}/call/state`;
  }

  private statusTopic(): string {
    return `${this.topicPrefix}/status`;
  }

  /** Every retained topic Timbre owns under the current prefix and phones, except status (which goes offline, not empty). */
  private currentRetainedTopics(): string[] {
    return [...[...this.phoneTopics.keys()].map((phoneId) => this.stateTopic(phoneId)), ...this.schemaMessages().keys()];
  }

  /**
   * On every (re)connect and phone change: mark Timbre online, clear retained state and schema left on old topics,
   * then overwrite every phone's state and the schema samples, so a crash, restart or rename leaves nothing stale. Clearing comes
   * first so a topic one phone gave up and another took ends with the new owner's state.
   */
  private publishCurrentState(client: MqttClient): void {
    this.publish(client, this.statusTopic(), 'online', true);
    for (const topic of this.staleRetainedTopics) this.publish(client, topic, '', true);
    this.staleRetainedTopics.clear();
    for (const phoneId of this.phoneTopics.keys()) {
      this.publish(client, this.stateTopic(phoneId), this.lineState(phoneId), true);
    }
    for (const [topic, message] of this.schemaMessages()) this.publish(client, topic, message, true);
  }

  private publish(client: MqttClient, topic: string, message: string, retain: boolean): void {
    try {
      client.publish(topic, message, { qos: 1, retain }, (error) => {
        if (error) this.log(`MQTT publish failed: ${error.message}`);
      });
    } catch (error) {
      this.log(`MQTT publish failed: ${this.errorMessage(error)}`);
    }
  }

  private closeClient(): void {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      // A clean disconnect suppresses the will, so say offline ourselves before leaving. A client that is
      // not connected is forced closed: a graceful end would wait forever for its queued publishes.
      const connected = client.connected;
      if (connected) this.publish(client, this.statusTopic(), 'offline', true);
      client.end(!connected, {}, (error) => {
        if (error) this.log(`MQTT disconnect failed: ${error.message}`);
      });
    } catch (error) {
      this.log(`MQTT disconnect failed: ${this.errorMessage(error)}`);
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private logConnectionFailure(error: unknown): void {
    const now = this.now();
    if (this.lastConnectionFailureAt === null || now - this.lastConnectionFailureAt >= CONNECTION_FAILURE_LOG_INTERVAL_MS) {
      this.log(`MQTT connection failed: ${this.errorMessage(error)}`);
      this.lastConnectionFailureAt = now;
    }
    this.connectionFailureActive = true;
  }

  private logConnectionRestored(): void {
    if (!this.connectionFailureActive) return;
    this.connectionFailureActive = false;
    this.lastConnectionFailureAt = null;
    this.log('MQTT connection restored');
  }
}
