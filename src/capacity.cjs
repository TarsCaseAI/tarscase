class EngineSlots {
  constructor(limit = 4) {
    this.limit = limit;
    this.active = new Set();
    this.waiting = new Map();
    this.queueSizes = new Map();
  }
  register(db) {
    this.queueSizes.set(
      db,
      db.prepare(
        'SELECT (SELECT count(*) FROM pending_inputs)+(SELECT count(*) FROM submissions WHERE draft IS NOT NULL) AS n',
      ),
    );
  }
  queued() {
    let count = 0;
    for (const [db, size] of this.queueSizes) {
      if (db.isOpen) count += size.get().n;
      else this.queueSizes.delete(db);
    }
    return count;
  }
  acquire(id, ready) {
    if (this.active.size < this.limit && !this.waiting.size) {
      this.active.add(id);
      return true;
    }
    this.waiting.set(id, ready);
    this.drain();
    return false;
  }
  release(id) {
    this.active.delete(id);
    this.drain();
  }
  drain() {
    while (this.active.size < this.limit && this.waiting.size) {
      const [id, ready] = this.waiting.entries().next().value;
      this.waiting.delete(id);
      this.active.add(id);
      queueMicrotask(() => {
        if (!ready()) this.release(id);
      });
    }
  }
}
module.exports = { EngineSlots };
