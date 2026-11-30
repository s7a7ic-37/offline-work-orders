export const states = ["Assigned", "In progress", "Complete"];
export const noteLimit = 280;
export const maximumRevision = 200;
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const examples = [
  { id: "WO-104", site: "North yard", title: "Replace loading-bay door seal", due: "Morning round" },
  { id: "WO-107", site: "Plant room", title: "Record extract fan reading", due: "Morning round" },
  { id: "WO-112", site: "West entrance", title: "Check exit light battery", due: "Afternoon round" },
];

export function editFrom(value) {
  if (!value || typeof value !== "object" || typeof value.key !== "string" || !uuid.test(value.key) ||
      !examples.some(order => order.id === value.id) || !Number.isInteger(value.base) ||
      value.base < 0 || value.base > maximumRevision || !states.includes(value.status) ||
      typeof value.note !== "string" || value.note.length > noteLimit) return null;
  const { key, id, base, status, note } = value;
  return { key, id, base, status, note };
}

export function sameEdit(receipt, edit) {
  return receipt.id === edit.id && receipt.base === edit.base && receipt.status === edit.status && receipt.note === edit.note;
}

export function revisionsFrom(value) {
  if (!Array.isArray(value) || value.length !== examples.length ||
      !value.every(revision => Number.isInteger(revision) && revision >= 0 && revision <= maximumRevision)) return null;
  return value;
}
