const maxPayload = 384;
const correctness = [null,false,true];

function putInteger(bytes, value) {
  while (value >= 128) {
    bytes.push(value % 128 + 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
}

const zigzag = value => value < 0 ? -2 * value - 1 : 2 * value;
const unzigzag = value => value % 2 ? -(value + 1) / 2 : value / 2;

function checksum(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

function idParts(id, at) {
  if (id === null) return [];
  const stamped = /^([0-9a-z]+)\.([0-9a-z]+)$/.exec(id);
  if (stamped && stamped[1] === at.toString(36)) {
    const entropy = Number.parseInt(stamped[2],36);
    if (entropy <= 0xffffffff && entropy.toString(36) === stamped[2]) return [entropy];
  }
  const old = id.split('-').map(Number);
  if (old.length === 4 && old.every(part=>Number.isInteger(part) && part >= 0 && part <= 0xffffffff) && old.join('-') === id) return old;
  return null;
}

function putWord(bytes, number) {
  bytes.push(number & 255,(number >>> 8) & 255,(number >>> 16) & 255,number >>> 24);
}

// Store small snapshots of sequential chapters without their repeated question IDs.
// The general format handles shuffled sessions and large histories.
export function encodeCompact([history,bookmarks,practice,lastPractice], topicForQuestion) {
  if (history.length + bookmarks.length + practice.length > maxPayload) return null;
  const bytes = [];
  const put = value=>putInteger(bytes,value);
  const base = history[0]?.[2] ?? practice[0]?.[3] ?? 0;
  const last = lastPractice ? practice.findIndex(([topic])=>topic === lastPractice) + 1 : 0;
  put(base);
  put(history.length);
  for (const [ref,option,at,ms,mode,correct,id] of history) {
    if (typeof ref !== 'number' || ![1,2,3,4].includes(option)) return null;
    const parts = idParts(id,at);
    if (!parts) return null;
    const idKind = parts.length === 4 ? 2 : parts.length;
    bytes.push(option-1 | mode << 2 | correctness.indexOf(correct) << 4 | idKind << 6);
    put(zigzag(ref));
    put(zigzag(at-base));
    put(ms);
    for (const part of parts) putWord(bytes,part);
  }
  put(bookmarks.length);
  for (const ref of bookmarks) {
    if (typeof ref !== 'number') return null;
    put(zigzag(ref));
  }
  put(practice.length);
  put(last);
  for (const [topic,positions,index,startedAt,elapsed,finished,activity] of practice) {
    const first = positions[0];
    if (typeof first !== 'number' || topicForQuestion(first) !== topic ||
        positions.slice(1).some(delta=>delta !== Math.sign(first))) return null;
    put(zigzag(first));
    put(positions.length);
    put(index);
    put(zigzag(startedAt-base));
    put(elapsed);
    put(activity.length * 2 + finished);
    for (const [position,option,time,order] of activity) {
      if (order || (option !== null && ![1,2,3,4].includes(option))) return null;
      put(position * 5 + (option ?? 0));
      put(time);
    }
  }
  if (bytes.length + 2 > maxPayload) return null;
  const crc = checksum(bytes);
  bytes.push(crc >>> 8,crc & 255);
  return Uint8Array.from(bytes);
}

export function decodeCompact(bytes, topicForQuestion, questionCount) {
  const invalid = () => new Error('Invalid compact progress code');
  if (bytes.length > maxPayload || bytes.length < 2) throw invalid();
  const expected = bytes[bytes.length-2] * 256 + bytes[bytes.length-1];
  const payload = bytes.subarray(0,-2);
  if (checksum(payload) !== expected) throw invalid();
  let offset = 0;
  function readByte() {
    if (offset >= payload.length) throw invalid();
    return payload[offset++];
  }
  function readInteger() {
    let result = 0;
    for (let place = 1; place <= Number.MAX_SAFE_INTEGER; place *= 128) {
      const byte = readByte();
      result += (byte & 127) * place;
      if (byte < 128 && Number.isSafeInteger(result)) return result;
    }
    throw invalid();
  }
  function readCount() {
    const count = readInteger();
    if (count > payload.length-offset) throw invalid();
    return count;
  }
  const readWord = () => (readByte() | readByte() << 8 | readByte() << 16 | readByte() << 24) >>> 0;
  const base = readInteger();
  const history = Array.from({length:readCount()},()=>{
    const flags = readByte();
    const ref = unzigzag(readInteger());
    const at = base+unzigzag(readInteger());
    const ms = readInteger();
    const kind = flags >>> 6;
    if (kind === 3) throw invalid();
    let id = null;
    if (kind === 1) id = at.toString(36)+'.'+readWord().toString(36);
    if (kind === 2) id = [readWord(),readWord(),readWord(),readWord()].join('-');
    return [ref,(flags & 3)+1,at,ms,(flags >>> 2) & 3,correctness[(flags >>> 4) & 3],id];
  });
  const bookmarks = Array.from({length:readCount()},()=>unzigzag(readInteger()));
  const practiceCount = readCount();
  const last = readInteger();
  let totalQuestions = 0;
  const practice = Array.from({length:practiceCount},()=>{
    const first = unzigzag(readInteger());
    const count = readInteger();
    const index = readInteger();
    const startedAt = base+unzigzag(readInteger());
    const elapsed = readInteger();
    const flags = readInteger();
    totalQuestions += count;
    if (!first || !count || totalQuestions > Math.max(questionCount * 2,5000) || flags > 2*(payload.length-offset)+1) throw invalid();
    const activity = Array.from({length:Math.floor(flags/2)},()=>{
      const entry = readInteger();
      return [Math.floor(entry/5),entry % 5 || null,readInteger(),null];
    });
    const direction = Math.sign(first);
    const positions = Array.from({length:count},(_,i)=>i ? direction : first);
    let topic;
    for (let i = 0; i < count && !topic; i++) topic = topicForQuestion(first+i*direction);
    return [topic,positions,index,startedAt,elapsed,flags % 2,activity];
  });
  if (offset !== payload.length || last > practice.length) throw invalid();
  return [history,bookmarks,practice.filter(row=>row[0]),practice[last-1]?.[0] ?? null];
}
