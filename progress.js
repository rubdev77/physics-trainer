import {encodeCompact, decodeCompact} from './progress-compact.js';

const compactPrefix = 'FIZIKA3.';
const prefix = 'FIZIKA2.';
const legacyPrefix = 'FIZIKA1.';
const maxBytes = 10 * 1024 * 1024;
const modes = ['practice','exam','review'];

async function transform(bytes, stream, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const {done,value} = await reader.read();
    if (done) return new Blob(chunks);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Progress code too large');
    }
    chunks.push(value);
  }
}

export async function createProgressCode(progress, questions) {
  const packed = packProgress(progress,questions);
  const compact = encodeCompact(packed,ref=>questions.get(unpackQuestion(ref))?.topicId);
  if (compact && compact.byteLength <= 75) return compactPrefix + encodeBase64(compact);
  const raw = new TextEncoder().encode(JSON.stringify(packed));
  if (raw.byteLength > maxBytes) throw new Error('Progress code too large');
  const compressed = await transform(raw,new CompressionStream('gzip'),maxBytes);
  if (compact && compact.byteLength < compressed.size) return compactPrefix + encodeBase64(compact);
  return prefix + encodeBase64(new Uint8Array(await compressed.arrayBuffer()));
}

function encodeBase64(bytes) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i,i+8192)));
  }
  return btoa(chunks.join('')).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}

export async function readProgressCode(code, questions) {
  const encoded = code.slice(prefix.length);
  const legacy = code.startsWith(legacyPrefix);
  const compact = code.startsWith(compactPrefix);
  if ((!legacy && !compact && !code.startsWith(prefix)) || encoded.length > Math.ceil(maxBytes * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error('Invalid progress code');
  }
  const raw = atob(encoded.replaceAll('-','+').replaceAll('_','/'));
  const bytes = Uint8Array.from(raw,character=>character.charCodeAt(0));
  if (compact) {
    const value = decodeCompact(bytes,ref=>questions.get(unpackQuestion(ref))?.topicId,questions.size);
    return validateProgress(unpackProgress(value,questions),questions);
  }
  const json = await transform(bytes,new DecompressionStream('gzip'),maxBytes);
  const value = JSON.parse(await json.text());
  return validateProgress(legacy ? value : unpackProgress(value,questions),questions);
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const invalid = () => new Error('Invalid progress data');

// Use signed question numbers for the existing banks. Other IDs stay as strings.
function packQuestion(id) {
  const match = /^bank([12])-([1-9]\d*)$/.exec(id);
  const number = Number(match?.[2]);
  return Number.isSafeInteger(number) ? number * (match[1] === '1' ? 1 : -1) : id;
}

function unpackQuestion(ref) {
  if (typeof ref === 'string') return ref;
  if (!Number.isSafeInteger(ref) || ref === 0) throw invalid();
  return `bank${ref > 0 ? 1 : 2}-${Math.abs(ref)}`;
}

function packOption(id, option) {
  const number = Number(option.slice(id.length+1));
  return option === `${id}-${number}` && isTime(number) ? number : option;
}

const unpackOption = (id,ref) => typeof ref === 'number' ? `${id}-${ref}` : ref;

function packProgress({attempts,marks,practiceByTopic,lastPractice}, questions) {
  const history = attempts.map(({id,questionId,optionId,at,ms,mode,correct})=>
    [packQuestion(questionId),packOption(questionId,optionId),at,ms,modes.indexOf(mode),correct,id ?? null]);
  const bookmarks = Object.keys(marks).filter(id=>marks[id]).map(packQuestion);
  const practice = Object.entries(practiceByTopic).map(([topic,session])=>{
    let previous = 0;
    const positions = [], activity = [];
    for (const [index,id] of session.ids.entries()) {
      const ref = packQuestion(id);
      positions.push(typeof ref === 'number' ? ref-previous : ref);
      previous = typeof ref === 'number' ? ref : 0;
      const option = session.answers[id];
      const time = session.times[id] || 0;
      const order = session.orders[id];
      const defaults = questions.get(id)?.options;
      const shuffled = order && (order.length !== defaults?.length || order.some((option,i)=>option !== defaults[i].id));
      if (option || time || shuffled) activity.push([index,option ? packOption(id,option) : null,time,
        shuffled ? order.map(option=>packOption(id,option)) : null]);
    }
    return [topic,positions,session.index,session.startedAt,session.elapsed,Number(Boolean(session.finished)),activity];
  });
  return [history,bookmarks,practice,lastPractice];
}

function unpackProgress(value, questions) {
  if (!Array.isArray(value)) throw invalid();
  const [history,bookmarks,practice,lastPractice] = value;
  if (![history,bookmarks,practice].every(Array.isArray)) throw invalid();
  const attempts = history.map(([ref,option,at,ms,mode,correct,id])=>{
    const questionId = unpackQuestion(ref);
    return {id:id ?? undefined,questionId,optionId:unpackOption(questionId,option),at,ms,mode:modes[mode],correct};
  });
  const marks = Object.fromEntries(bookmarks.map(ref=>[unpackQuestion(ref),true]));
  const practiceByTopic = Object.fromEntries(practice.map(([topic,positions,index,startedAt,elapsed,finished,activity])=>{
    if (typeof topic !== 'string' || !Array.isArray(positions) || !Array.isArray(activity)) throw invalid();
    let previous = 0;
    const ids = positions.map(delta=>{
      const ref = typeof delta === 'number' ? previous+delta : delta;
      previous = typeof ref === 'number' ? ref : 0;
      return unpackQuestion(ref);
    });
    const answers = {}, times = {}, orders = {};
    for (const [position,option,time,order] of activity) {
      if (!isTime(position) || position >= ids.length || !isTime(time) || (order !== null && !Array.isArray(order))) throw invalid();
      const id = ids[position];
      if (!questions.has(id)) continue;
      if (option !== null) answers[id] = unpackOption(id,option);
      if (time) times[id] = time;
      if (order) orders[id] = order.map(ref=>unpackOption(id,ref));
    }
    return [topic,{ids,index,startedAt,elapsed,finished:finished === 1,answers,times,orders}];
  }));
  return {attempts,marks,practiceByTopic,lastPractice};
}

function validateProgress(progress, questions) {
  if (!isObject(progress) || !Array.isArray(progress.attempts) || !isObject(progress.marks) || !isObject(progress.practiceByTopic)) {
    throw invalid();
  }
  const attempts = [];
  for (const attempt of progress.attempts) {
    if (!isObject(attempt) || typeof attempt.questionId !== 'string' || typeof attempt.optionId !== 'string' ||
        !modes.includes(attempt.mode) || !isTime(attempt.at) || !isTime(attempt.ms) ||
        ![true,false,null].includes(attempt.correct) ||
        (attempt.id !== undefined && (typeof attempt.id !== 'string' || attempt.id.length > 100))) throw invalid();
    const question = questions.get(attempt.questionId);
    if (!question?.options.some(option=>option.id === attempt.optionId)) continue;
    const {id,questionId,optionId,correct,ms,mode,at} = attempt;
    attempts.push({id,questionId,optionId,correct,ms,mode,at});
  }
  const marks = Object.fromEntries(Object.entries(progress.marks).filter(([id,mark])=>mark === true && questions.has(id)));
  const practiceByTopic = {};
  for (const [topic,session] of Object.entries(progress.practiceByTopic)) {
    if (!isObject(session) || !Array.isArray(session.ids) || !session.ids.every(id=>typeof id === 'string') ||
        !isObject(session.answers) || !isObject(session.orders) || !isObject(session.times) ||
        !isTime(session.elapsed) || !isTime(session.startedAt) || !isTime(session.index)) throw invalid();
    const ids = [...new Set(session.ids.filter(id=>questions.get(id)?.topicId === topic))];
    if (!ids.length) continue;
    const answers = {}, times = {}, orders = {};
    for (const id of ids) {
      const options = questions.get(id).options.map(option=>option.id);
      const order = session.orders[id];
      orders[id] = Array.isArray(order) && order.length === options.length &&
        options.every(option=>order.includes(option)) ? order : options;
      if (options.includes(session.answers[id])) answers[id] = session.answers[id];
      if (isTime(session.times[id])) times[id] = session.times[id];
    }
    const index = session.ids.slice(0,session.index).filter(id=>ids.includes(id)).length;
    practiceByTopic[topic] = {mode:'practice',ids,answers,times,orders,index:Math.min(index,ids.length-1),
      startedAt:session.startedAt,elapsed:session.elapsed,deadline:null,finished:session.finished === true};
  }
  const lastPractice = Object.hasOwn(practiceByTopic,progress.lastPractice) ? progress.lastPractice : null;
  return {attempts,marks,practiceByTopic,lastPractice};
}

function attemptKey({id,questionId,optionId,correct,ms,mode,at}) {
  return id || JSON.stringify([questionId,optionId,correct,ms,mode,at]);
}

function mergePractice(local, incoming, latestAnswers) {
  if (!local) return incoming;
  const ids = [...new Set([...local.ids,...incoming.ids])];
  const answers = {...local.answers};
  for (const [id,option] of Object.entries(incoming.answers)) {
    const current = answers[id];
    const timestamps = latestAnswers.get(id);
    if (!current || (timestamps?.get(option) ?? -1) > (timestamps?.get(current) ?? -1)) answers[id] = option;
  }
  const times = {...local.times};
  for (const [id,ms] of Object.entries(incoming.times)) times[id] = Math.max(times[id] || 0,ms);
  const answered = Object.keys(answers).length;
  const coversAll = session=>session.ids.length === ids.length && Object.keys(session.answers).length === answered;
  const finished = Boolean((local.finished && incoming.finished) ||
    (local.finished && coversAll(local)) || (incoming.finished && coversAll(incoming)));
  return {...local,ids,answers,times,orders:{...incoming.orders,...local.orders},
    elapsed:Math.max(local.elapsed,incoming.elapsed),finished};
}

export function mergeProgress(state, imports) {
  const byKey = new Map(state.attempts.map(attempt=>[attemptKey(attempt),attempt]));
  for (const {attempts} of imports) {
    for (const attempt of attempts) {
      const key = attemptKey(attempt);
      if (!byKey.has(key)) byKey.set(key,attempt);
    }
  }
  const attempts = [...byKey].sort(([aKey,a],[bKey,b])=>a.at-b.at || (aKey < bKey ? -1 : 1)).map(([,attempt])=>attempt);
  const latestAnswers = new Map();
  for (const {questionId,optionId,mode,at} of attempts) {
    if (mode !== 'practice') continue;
    if (!latestAnswers.has(questionId)) latestAnswers.set(questionId,new Map());
    latestAnswers.get(questionId).set(optionId,at);
  }
  const marks = {...state.marks};
  const practiceByTopic = {...state.practiceByTopic};
  let lastPractice = state.lastPractice;
  for (const progress of imports) {
    Object.assign(marks,progress.marks);
    for (const [topic,session] of Object.entries(progress.practiceByTopic)) {
      practiceByTopic[topic] = mergePractice(practiceByTopic[topic],session,latestAnswers);
    }
    if (!lastPractice) lastPractice = progress.lastPractice;
  }
  return {...state,attempts,marks,practiceByTopic,lastPractice};
}
