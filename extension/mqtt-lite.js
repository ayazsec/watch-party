// Kiçik MQTT 3.1.1 klienti (WebSocket üzərindən, yalnız QoS 0).
// Kitabxanasız: service worker-də də, adi səhifədə də işləyir.
(function (g) {
  const te = new TextEncoder();

  function varint(n) {
    const out = [];
    do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 128; out.push(b); } while (n > 0);
    return out;
  }
  function str(s) { const b = te.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
  function bytes(u8) { return [u8.length >> 8, u8.length & 255, ...u8]; }
  function packet(type, body) { return new Uint8Array([type, ...varint(body.length), ...body]); }

  class MqttLite {
    // opts: { url, clientId, keepalive, will: { topic, payload(Uint8Array) } }
    constructor(opts) {
      this.o = opts;
      this.buf = new Uint8Array(0);
      this.onmessage = null; this.onclose = null;
      this.closed = false;
      this.pid = 1;
    }

    connect(timeoutMs = 7000) {
      return new Promise((resolve, reject) => {
        let done = false;
        const fail = (e) => { if (!done) { done = true; try { this.ws.close(); } catch (x) {} reject(e); } };
        const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs);
        let ws;
        try { ws = this.ws = new WebSocket(this.o.url, 'mqtt'); } catch (e) { return fail(e); }
        ws.binaryType = 'arraybuffer';
        ws.onerror = () => fail(new Error('ws-error'));
        ws.onopen = () => {
          let flags = 0x02;
          const payload = [...str(this.o.clientId)];
          if (this.o.will) { flags |= 0x04; payload.push(...str(this.o.will.topic), ...bytes(this.o.will.payload)); }
          const ka = this.o.keepalive || 30;
          ws.send(packet(0x10, [...str('MQTT'), 4, flags, ka >> 8, ka & 255, ...payload]));
        };
        ws.onclose = () => {
          clearInterval(this.ping);
          if (!done) return fail(new Error('closed'));
          if (!this.closed) { this.closed = true; this.onclose && this.onclose(); }
        };
        ws.onmessage = (ev) => {
          const chunk = new Uint8Array(ev.data);
          const merged = new Uint8Array(this.buf.length + chunk.length);
          merged.set(this.buf); merged.set(chunk, this.buf.length);
          this.buf = merged;
          this._parse((type, body) => {
            if (type === 2) { // CONNACK
              clearTimeout(timer);
              if (body[1] !== 0) return fail(new Error('connack-' + body[1]));
              done = true;
              const ka = this.o.keepalive || 30;
              this.ping = setInterval(() => this._send(new Uint8Array([0xc0, 0])), ka * 1000 * 0.6);
              resolve();
            } else if (type === 3 && this.onmessage) { // PUBLISH (QoS 0)
              const tl = (body[0] << 8) | body[1];
              const topic = new TextDecoder().decode(body.subarray(2, 2 + tl));
              this.onmessage(topic, body.slice(2 + tl));
            }
          });
        };
      });
    }

    _parse(cb) {
      for (;;) {
        const b = this.buf;
        if (b.length < 2) return;
        let len = 0, mul = 1, i = 1, byte;
        do {
          if (i >= b.length) return;
          byte = b[i++]; len += (byte & 127) * mul; mul *= 128;
        } while (byte & 128);
        if (b.length < i + len) return;
        const type = b[0] >> 4;
        const body = b.subarray(i, i + len);
        this.buf = b.slice(i + len);
        cb(type, body);
      }
    }

    _send(u8) { if (this.ws && this.ws.readyState === 1) this.ws.send(u8); }

    subscribe(topic) {
      const id = this.pid++ & 0xffff || 1;
      this._send(packet(0x82, [id >> 8, id & 255, ...str(topic), 0]));
    }

    publish(topic, payloadU8) {
      this._send(packet(0x30, [...str(topic), ...payloadU8]));
    }

    end() {
      this.closed = true;
      clearInterval(this.ping);
      this._send(new Uint8Array([0xe0, 0]));
      try { this.ws.close(); } catch (e) {}
    }
  }

  g.MqttLite = MqttLite;
})(typeof self !== 'undefined' ? self : this);
