// =====================================================================
// Outbound rules: shared helpers
// =====================================================================
const ROUTE_SLOTS = 5;
const routeSet = (x) => !!x && Number(x.TrunkId) > 0; // 3CX uses TrunkId -1 for an unconfigured route
const byPrio = (a, b) => (Number(a.Priority) || 0) - (Number(b.Priority) || 0);

// 3CX changes the order the way its console does: one rule one place up or down (Pbx.MoveUpDown).
// The moves that turn order `from` into order `to`: of the two plans with the fewest moves (moving rules up from
// the top, or down from the bottom), the one that moves the fewest different rules, so dragging one rule moves
// only that rule.
function moveSteps(from, to) {
  const plan = (up) => {
    const cur = [...from], steps = [];
    const ids = up ? to : [...to].reverse();
    ids.forEach((id, n) => {
      const target = up ? n : to.length - 1 - n;
      for (let j = cur.indexOf(id); up ? j > target : j < target; j += up ? -1 : 1) {
        const k = up ? j - 1 : j + 1;
        [cur[j], cur[k]] = [cur[k], cur[j]];
        steps.push({ id, up });
      }
    });
    return steps;
  };
  const [a, b] = [plan(true), plan(false)];
  return new Set(b.map((x) => x.id)).size < new Set(a.map((x) => x.id)).size ? b : a;
}

// "100-199, 205" <-> [{From,To}] (extensions) or plain string (number length)
const rangesToText = (v) => {
  if (v == null) return '';
  if (!Array.isArray(v)) return String(v);
  return v.map((x) => (x && typeof x === 'object'
    ? (!x.To || x.From === x.To ? x.From : `${x.From}-${x.To}`) : x)).filter((x) => x != null && x !== '').join(', ');
};
const parseRanges = (text) => String(text).split(/[,;\s]+/).filter(Boolean).map((t) => {
  const [a, b] = t.split('-');
  return [a, b || a];
});
const rangesValid = (text) => String(text).split(/[,;\s]+/).filter(Boolean).every((t) => /^\d+(-\d+)?$/.test(t));
// Returns the original value when the text was not changed, so untouched fields are never rewritten
const textToDnRanges = (text, old) => (rangesToText(old) === text.trim() ? old
  : parseRanges(text).map(([From, To]) => ({ From, To })));
const textToLength = (text, old) => {
  if (rangesToText(old) === text.trim()) return old;
  return Array.isArray(old) ? text.split(/[,;\s]+/).filter(Boolean) : text.trim();
};

// First query: the same request the 3CX console sends for the trunk list of an outbound rule
// (no messaging-only trunks such as WhatsApp and Facebook). Second: fallback for other 3CX versions.
const TRUNK_QUERIES = [
  '/Trunks?$filter=(' + ['Provider', 'Analog', 'BridgeMaster', 'BridgeSlave', 'BridgeSlaveOverTunnel']
    .map((t) => `Gateway/Type eq '${t}'`).join(' or ') +
    ") and not (Messaging/Provider eq 'facebook' or Messaging/Provider eq 'whatsapp' or Tags/any(t: t eq 'WM'))" +
    '&$select=Id,Gateway($select=Name),Groups&$expand=Groups($select=GroupId,Name)',
  '/Trunks?$select=Id,Number,Gateway',
];

// The tester looks up trunks that rules already use, so it needs all of them, with their caller ID settings
const TRUNKS_TESTER = ['Id,ExternalNumber,OutboundCallerID,OutCIDFormatting,Gateway($select=Name)',
  'Id,Number,ExternalNumber,OutboundCallerID,OutCIDFormatting,Gateway'].map((x) => '/Trunks?$select=' + x);

async function loadOutbound(trunkQueries = TRUNK_QUERIES) {
  const depts = await getDepartments().catch(() => []);
  // EmergencyRule is not shown, but duplicate and export have to keep it
  const data = await getAll('/OutboundRules?$select=Id,Name,Prefix,Priority,NumberLengthRanges,DNRanges,GroupIds,GroupNames,Routes,EmergencyRule&$orderby=Priority');
  const rules = data.map(stripOdata).sort(byPrio);
  let trunks = [];
  let loaded = true;
  try {
    trunks = (await firstWorking(trunkQueries)).map((t) => ({
      id: t.Id, name: t.Gateway?.Name || t.Number || '#' + t.Id,
      mainNumber: t.ExternalNumber, callerId: t.OutboundCallerID, reformats: !!t.OutCIDFormatting?.length,
    }));
  } catch { loaded = false; }
  // Trunks that only appear in existing rules: keep their name, but do not offer them for other rules.
  // If the trunk list could not be loaded, they are all there is to choose from.
  rules.forEach((r) => (r.Routes || []).forEach((x) => {
    if (routeSet(x) && x.TrunkName && !trunks.some((t) => t.id === x.TrunkId)) trunks.push({ id: x.TrunkId, name: x.TrunkName, ruleOnly: loaded });
  }));
  trunks.sort((a, b) => cmp(a.name, b.name));
  return { depts, rules, trunks };
}

// Emergency numbers (System › Emergency in the console) are outbound rules too, with EmergencyRule set; Prefix is the
// number, such as 112. 3CX checks them before the outbound rules, from the top: the first one with the number that is
// for the caller (its extension or department; neither = everyone) is used, so a rule for everyone belongs at the bottom.
// How to write them comes from a customer's working XAPI calls (3CX forum, thread 135770, January 2026): POST
// OutboundRules with EmergencyRule true and NumberLengthRanges the length of the number; Priority must be unique (else
// 400), and the extensions may not overlap those of another emergency rule.
const RULE_FIELDS = 'Id,Name,Prefix,Priority,NumberLengthRanges,DNRanges,GroupIds,GroupNames,Routes';
const EMERGENCY_QUERIES = [`?$select=${RULE_FIELDS}&$orderby=Priority`, '']
  .map((x) => '/OutboundRules/Pbx.GetEmergencyOutboundRules()' + x);
const loadEmergency = async () => (await firstWorking(EMERGENCY_QUERIES)).map((r) => ({ ...stripOdata(r), EmergencyRule: true })).sort(byPrio);
const forEveryone = (r) => !r.DNRanges?.length && !r.GroupIds?.length;
const sameNumber = (a, b) => String(a.Prefix ?? '').trim() === String(b.Prefix ?? '').trim();
const isEmergencyNumber = (v) => /^[0-9*#]+$/.test(String(v ?? '').trim());

const trunkName = (x, trunks) => x.TrunkName || trunks.find((t) => t.id === x.TrunkId)?.name || '#' + x.TrunkId;
const ruleDepts = (r, depts) => {
  const ids = r.GroupIds || [];
  // An id that is not in the department list is a hidden department; '#id' only if the list could not be loaded
  const names = ids.map((id, i) => depts.find((d) => d.id === id)?.name || r.GroupNames?.[i] || (depts.length ? '' : '#' + id))
    .filter((n) => n && !isHiddenDept(n));
  return ids.length && !names.length ? ['hidden department'] : names;
};
const routeText = (x, trunks) => {
  const extra = [Number(x.StripDigits) ? `strip ${x.StripDigits}` : '', x.Prepend ? `prepend ${x.Prepend}` : '',
    x.Append ? `append ${x.Append}` : '', x.CallerID ? `CID ${x.CallerID}` : ''].filter(Boolean).join(', ');
  return trunkName(x, trunks) + (extra ? ` (${extra})` : '');
};
const emptyRoute = () => ({ TrunkId: -1, TrunkName: '', StripDigits: 0, Prepend: '', CallerID: '' });
function setRouteTrunk(route, id, trunks) {
  route.TrunkId = id;
  if (id > 0) route.TrunkName = trunks.find((t) => t.id === id)?.name || route.TrunkName;
  else if ('TrunkName' in route) route.TrunkName = '';
}
