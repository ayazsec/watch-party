// MQTT 3.1.1 over binary WebSocket. The room transport uses QoS 0 only.
(function (g) {
  const te = new TextEncoder();
  const td = new TextDecoder('utf-8', { fatal: true });
  const MAX_PACKET = 9216;
  const MAX_BUFFER = 64 * 1024;
  const MAX_TOPIC = 128;

  function varint(n) {
    const out = [];
    do {
      const low = n % 128;
      n = Math.floor(n / 128);
      out.push(low | (n ? 128 : 0));
    } while (n);
    return out;
  }
  function str(s) {
    const b = te.encode(s);
    return [b.length >> 8, b.length & 255, ...b];
  }
  function packet(type, body) { return new Uint8Array([type, ...varint(body.length), ...body]); }

  class MqttLite {
    constructor(url, clientId, topic) {
      Object.assign(this, { url, clientId, topic });
      this.buf = new Uint8Array(0);
      this.onmessage = null;
      this.onclose = null;
      this.closed = false;
    }

    connect(timeoutMs = 10000) {
      return new Promise((resolve, reject) => {
        const ws = this.ws = new WebSocket(this.url, 'mqtt');
        let phase = 'connect';
        let awaitingPing = false;
        let failed = false;
        const timer = setTimeout(() => abort('timeout'), timeoutMs);
        const abort = (reason) => {
          if (failed) return;
          failed = true;
          if (phase !== 'ready') reject(new Error(reason));
          ws.close();
        };
        ws.binaryType = 'arraybuffer';
        ws.onerror = () => abort('ws-error');
        ws.onopen = () => this._send(packet(0x10, [...str('MQTT'), 4, 2, 0, 30, ...str(this.clientId)]));
        ws.onclose = () => {
          clearTimeout(timer);
          clearInterval(this.ping);
          if (phase !== 'ready') reject(new Error('closed'));
          if (!this.closed) this.onclose?.();
          this.closed = true;
        };
        ws.onmessage = ({ data }) => {
          if (failed || this.closed) return;
          try {
            this._parse(data, (header, body) => {
              if (header === 0x20 && phase === 'connect' && body.length === 2 && body[0] === 0 && body[1] === 0) {
                phase = 'subscribe';
                this._send(packet(0x82, [0, 1, ...str(this.topic), 0]));
                return;
              }
              if (header === 0x90 && phase === 'subscribe' && body.length === 3 &&
                  body[0] === 0 && body[1] === 1 && body[2] === 0) {
                phase = 'ready';
                clearTimeout(timer);
                this.ping = setInterval(() => {
                  if (awaitingPing) { abort('ping timeout'); return; }
                  awaitingPing = true;
                  this._send(new Uint8Array([0xc0, 0]));
                }, 18000);
                resolve();
                return;
              }
              if (phase === 'ready' && header === 0xd0 && !body.length) {
                awaitingPing = false;
                return;
              }
              if (phase !== 'ready' || (header !== 0x30 && header !== 0x31) || body.length < 3) {
                throw new Error('invalid server packet');
              }
              const len = (body[0] << 8) | body[1];
              if (len < 1 || len > MAX_TOPIC || len + 2 > body.length) throw new Error('invalid topic size');
              const topic = td.decode(body.subarray(2, 2 + len));
              if (/[\x00+#]/.test(topic)) throw new Error('invalid topic');
              if (header === 0x30 && topic === this.topic) this.onmessage?.(topic, body.slice(2 + len));
            });
          } catch {
            abort('invalid server packet');
          }
        };
      });
    }

    _parse(data, consume) {
      if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_BUFFER - this.buf.length) {
        throw new Error('receive buffer limit');
      }
      const chunk = new Uint8Array(data);
      const b = new Uint8Array(this.buf.length + chunk.length);
      b.set(this.buf);
      b.set(chunk, this.buf.length);
      let start = 0;
      while (b.length > start + 1) {
        let len = 0, i = start + 1, byte;
        do {
          if (i === b.length) { this.buf = b.slice(start); return; }
          const offset = i - start - 1;
          byte = b[i++];
          if (offset === 3 && (byte & 128)) throw new Error('remaining length has more than four bytes');
          len += (byte & 127) * 128 ** offset;
          if (len > MAX_PACKET) throw new Error('packet limit');
        } while (byte & 128);
        if (i + len > b.length) break;
        consume(b[start], b.subarray(i, i + len));
        start = i + len;
      }
      this.buf = b.slice(start);
    }

    _send(u8) {
      if (this.ws?.readyState === 1 && this.ws.bufferedAmount < MAX_BUFFER) this.ws.send(u8);
    }

    publish(topic, payload) {
      this._send(packet(0x30, [...str(topic), ...payload]));
    }

    end() {
      if (this.closed) return;
      this.closed = true;
      clearInterval(this.ping);
      this._send(new Uint8Array([0xe0, 0]));
      this.ws?.close();
    }
  }

  g.MqttLite = MqttLite;
})(self);
