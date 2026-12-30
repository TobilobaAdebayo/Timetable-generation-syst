// Runs the evaluation entries against the real app code and saves the results as CSV.
// Development only. With the app running (npm run dev) and a timetable officer signed in,
// open the browser console and enter, for example:
//
//   const t = await import('/src/evaluation/run.js')
//   await t.accuracy()   // 600 entries checked, then saved if the checks accept them
//   await t.direct()     // the 300 invalid entries sent straight to the database
//   await t.pairs()      // 300 pairs of overlapping entries sent at the same moment
//   await t.timing(500)  // 20 warm-up and 300 timed checks; also 100, 1000 and 5000
//   await t.users(5)     // the 300 checks for 5000 sessions, shared by 5 simulated users; also 10
//   await t.groups()     // every session of each class group checked again, 3 times per group, 500 sessions
//
// Every session that a test manages to save is deleted again straight away.
import api from '../services/api';
import { supabase } from '../lib/supabase';
import tests from './entries.json';
 
async function readAll(table, columns, filter) {
  const rows = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await filter(supabase.from(table).select(columns)).order(columns.split(',')[0]).range(from, from + 499);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...data);
    if (data.length < 500) return rows;
  }
}
 
async function countStored(sessionId) {
  const { count, error } = await supabase.from('schedules').select('schedule_id', { count: 'exact', head: true }).eq('session_id', sessionId);
  if (error) throw new Error(error.message);
  return count;
}
 
/** Look up the database numbers behind the names used in the test entries. */
async function open(size) {
  const { data: session } = await supabase.from('sessions').select('session_id').eq('name', `TEST ${size}`).maybeSingle();
  if (!session) throw new Error(`Academic session "TEST ${size}" was not found. Load it first.`);
  const sid = session.session_id;
  const inSession = (q) => q.eq('session_id', sid);
  const [semesters, groups, lecturers, courses, venues, stored] = await Promise.all([
    readAll('semesters', 'semester_id', inSession),
    readAll('class_groups', 'group_id,name,department,level,student_count', inSession),
    readAll('lecturers', 'lecturer_id,name', inSession),
    readAll('courses', 'course_id,course_code', inSession),
    readAll('venues', 'venue_id,name,capacity', (q) => q.like('name', 'TEST-%')),
    countStored(sid),
  ]);
  if (stored !== size) throw new Error(`"TEST ${size}" holds ${stored} sessions instead of ${size}. Remove the test data and load it again.`);
  const group = new Map(groups.map((g) => [`${g.department}|${g.level}|${g.name}`, g]));
  const lecturer = new Map(lecturers.map((l) => [l.name, l.lecturer_id]));
  const course = new Map(courses.map((c) => [c.course_code, c.course_id]));
  const venue = new Map(venues.map((v) => [v.name, v]));
  const resolve = ([code, names, department, level, teacher, room, day, start, end]) => {
    const chosen = names.map((n) => group.get(`${department}|${level}|${n}`));
    const v = venue.get(room);
    return {
      level, capacity: v.capacity, students: chosen.reduce((sum, g) => sum + g.student_count, 0),
      data: {
        session_id: sid, semester_id: semesters[0].semester_id, course_id: course.get(code), lecturer_id: lecturer.get(teacher),
        venue_id: v.venue_id, class_group_id: chosen[0].group_id, group_ids: chosen.map((g) => g.group_id),
        day, start_time: start, end_time: end, duration_hours: Number(end.slice(0, 2)) - Number(start.slice(0, 2)),
        created_by_role: 'school-officer',
      },
    };
  };
  return { sid, resolve, groups, venues };
}
 
/** The checks that LectureScheduler makes before it shows "Schedule available": two in the browser, then the server checks. */
async function check({ level, capacity, students, data: d }) {
  if (d.start_time < '14:00' && d.end_time > '13:00') return ['H4', 'No class can be scheduled at 1-2 PM (break).'];
  if (students > 0 && capacity > 0 && students > capacity) return ['H5', `Venue capacity (${capacity}) is less than total class size (${students}).`];
  const { rule, message } = await api.checkScheduleEntry({
    sessionId: d.session_id, semesterId: d.semester_id, courseId: d.course_id, lecturerId: d.lecturer_id, venueId: d.venue_id,
    groupIds: d.group_ids, level, day: d.day, startTime: d.start_time, endTime: d.end_time, durationHours: d.duration_hours,
    excludeScheduleId: d.schedule_id,
  });
  return [rule, message];
}
 
async function remove(id) {
  const { data, error } = await supabase.from('schedules').delete().eq('schedule_id', id).select('schedule_id');
  if (error || data.length !== 1) throw new Error(`Test session ${id} could not be deleted: ${error?.message ?? 'not permitted'}`);
}
 
/** Send one entry straight to the database, without any of the app's checks. */
async function insert(d) {
  const slot_id = d.slot_id ?? await api._getOrCreateTimeSlot(d.day, d.start_time, d.end_time);
  if (slot_id == null) throw new Error('The time slot could not be created.');
  const { data, error } = await supabase.from('schedules').insert([{
    session_id: d.session_id, semester_id: d.semester_id, course_id: d.course_id, lecturer_id: d.lecturer_id, venue_id: d.venue_id,
    group_id: d.class_group_id, group_ids: d.group_ids, slot_id, status: 'scheduled', created_by_role: d.created_by_role,
  }]).select('schedule_id').single();
  return { id: data?.schedule_id, code: error?.code ?? '', message: error?.message ?? '' };
}
 
function save(name, rows) {
  const columns = Object.keys(rows[0]);
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [columns, ...rows.map((r) => columns.map((c) => r[c]))].map((r) => r.map(cell).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv' }));
  link.download = `${name}_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`;
  link.click();
  return rows;
}
 
async function each(items, work) {
  const rows = [];
  for (const [i, item] of items.entries()) {
    rows.push(await work(item));
    if ((i + 1) % 50 === 0) console.log(`${i + 1} of ${items.length}`);
  }
  return rows;
}
 
async function finish(name, sid, size, rows) {
  const left = await countStored(sid);
  if (left !== size) console.warn(`"TEST ${size}" now holds ${left} sessions instead of ${size}. Load it again before the next test.`);
  return save(name, rows);
}
 
export async function accuracy() {
  const { sid, resolve } = await open(500);
  const rows = await each(tests[500].accuracy, async (e) => {
    const entry = resolve(e.entry);
    let [rule, message] = await check(entry);
    let stage = rule ? 'check' : '';
    if (!rule) {
      const r = await api.createSchedule(entry.data);
      if (r.success) await remove(r.data.schedule_id);
      else [stage, message] = ['save', r.error];
    }
    const verdict = stage ? 'blocked' : 'accepted';
    return { id: e.id, kind: e.kind, expected: e.expected, verdict, correct: (verdict === 'accepted') === (e.expected === 'valid'), blocked_at: stage, rule_reported: rule, message };
  });
  return finish('accuracy', sid, 500, rows);
}
 
export async function direct() {
  const { sid, resolve } = await open(500);
  const rows = await each(tests[500].accuracy.filter((e) => e.expected !== 'valid'), async (e) => {
    const row = { id: e.id, kind: e.kind, expected: e.expected };
    try {
      const r = await insert(resolve(e.entry).data);
      if (r.id) await remove(r.id);
      return { ...row, result: r.id ? 'stored' : 'refused', error_code: r.code, message: r.message, correct: !r.id };
    } catch (error) {
      return { ...row, result: 'error', error_code: error.code ?? '', message: error.message, correct: false };
    }
  });
  return finish('direct', sid, 500, rows);
}
 
export async function pairs() {
  const { sid, resolve } = await open(500);
  const rows = await each(tests[500].pairs, async (p) => {
    const both = [resolve(p.first).data, resolve(p.second).data];
    for (const d of both) d.slot_id = await api._getOrCreateTimeSlot(d.day, d.start_time, d.end_time);
    const r = await Promise.all(both.map(insert));
    const stored = r.filter((x) => x.id);
    for (const x of stored) await remove(x.id);
    return { id: p.id, shared: p.shared, stored: stored.length, exactly_one: stored.length === 1, error_code: r.map((x) => x.code).join(' ').trim(), message: r.map((x) => x.message).join(' ').trim() };
  });
  return finish('pairs', sid, 500, rows);
}
 
export async function timing(size) {
  const { sid, resolve } = await open(size);
  for (const e of tests[size].warmup) await check(resolve(e.entry));
  const rows = await each(tests[size].timing, async (e) => {
    const entry = resolve(e.entry);
    const start = performance.now();
    const [rule] = await check(entry);
    const ms = performance.now() - start;
    const verdict = rule ? 'blocked' : 'accepted';
    return { size, id: e.id, kind: e.kind, expected: e.expected, verdict, correct: (verdict === 'accepted') === (e.expected === 'valid'), milliseconds: ms.toFixed(1) };
  });
  return finish(`timing_${size}`, sid, size, rows);
}
 
/** Count the requests sent while a test runs, and those that failed: the app's checks do not report a failed request. */
function watchRequests() {
  const { rest } = supabase;
  const send = rest?.fetch;
  if (!send) throw new Error('The requests cannot be counted with this version of supabase-js. Send this message to Claude.');
  const totals = { requests: 0, failed_requests: 0 };
  rest.fetch = async (...args) => {
    totals.requests++;
    try {
      const response = await send(...args);
      if (!response.ok) totals.failed_requests++;
      return response;
    } catch (error) {
      totals.failed_requests++;
      throw error;
    }
  };
  return () => {
    rest.fetch = send;
    return totals;
  };
}
 
/** Simulated users in one browser. Each starts its next check as soon as the last one has ended. */
export async function users(count, size = 5000) {
  const { sid, resolve } = await open(size);
  for (const e of tests[size].warmup) await check(resolve(e.entry));
  const stop = watchRequests();
  const queue = tests[size].timing;
  const rows = [];
  await Promise.all(Array.from({ length: count }, async (_, user) => {
    for (let i = user; i < queue.length; i += count) {
      const e = queue[i];
      const entry = resolve(e.entry);
      const start = performance.now();
      const [rule] = await check(entry);
      const ms = performance.now() - start;
      const verdict = rule ? 'blocked' : 'accepted';
      rows.push({ users: count, user: user + 1, size, id: e.id, kind: e.kind, expected: e.expected, verdict, correct: (verdict === 'accepted') === (e.expected === 'valid'), milliseconds: ms.toFixed(1) });
      if (rows.length % 50 === 0) console.log(`${rows.length} of ${queue.length}`);
    }
  }));
  const totals = stop();
  console.log(totals);
  return finish(`users_${count}`, sid, size, rows.map((row) => ({ ...row, ...totals })));
}
 
/** Read the sessions of one class group and check each of them again, all at the same time. */
export async function groups(size = 500, repeats = 3) {
  const { sid, groups: all, venues } = await open(size);
  const students = new Map(all.map((g) => [g.group_id, g.student_count]));
  const capacity = new Map(venues.map((v) => [v.venue_id, v.capacity]));
  const recheck = async (group) => {
    const { data, error } = await api.getSchedulesWithDetails({ session_id: sid, group_id: group.group_id });
    if (error || !Array.isArray(data)) throw new Error(`The sessions of ${group.name} could not be read.`);
    const verdicts = await Promise.all(data.map((x) => check({
      level: group.level, capacity: capacity.get(x.venue_id), students: x.group_ids.reduce((sum, id) => sum + students.get(id), 0),
      data: { ...x, day: x.day_of_week, duration_hours: Number(x.end_time.slice(0, 2)) - Number(x.start_time.slice(0, 2)) },
    })));
    return verdicts.map(([rule]) => rule);
  };
  for (const g of all.slice(0, 5)) await recheck(g);
  const order = Array.from({ length: repeats }, (_, i) => all.map((g) => [i + 1, g])).flat();
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const stop = watchRequests();
  const rows = await each(order, async ([repeat, g]) => {
    const start = performance.now();
    const rules = await recheck(g);
    const ms = performance.now() - start;
    const broken = rules.filter(Boolean);
    return { size, group: `${g.department} ${g.level} ${g.name}`, repeat, sessions: rules.length, broken: broken.length, rules: broken.join(' '), correct: rules.length > 0 && broken.length === 0, milliseconds: ms.toFixed(1) };
  });
  const totals = stop();
  console.log(totals);
  return finish('groups', sid, size, rows.map((row) => ({ ...row, ...totals })));
}
 