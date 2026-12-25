import type { Usage } from "../state/protocol";

const radius = 6.5;
const circumference = 2 * Math.PI * radius;

export function ContextRing({ usage }: { usage: Usage | null }) {
  if (!usage || usage.used <= 0 || usage.size <= 0) {
    return null;
  }
  const share = Math.min(usage.used / usage.size, 1);
  const label = `Context ${Math.round(share * 100)}%`;
  return (
    <svg
      className="context-ring"
      width={15}
      height={15}
      viewBox="0 0 15 15"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      <circle className="context-ring-track" cx={7.5} cy={7.5} r={radius} />
      <circle
        className="context-ring-value"
        cx={7.5}
        cy={7.5}
        r={radius}
        strokeDasharray={`${share * circumference} ${circumference}`}
      />
    </svg>
  );
}
