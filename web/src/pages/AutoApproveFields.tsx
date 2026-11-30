import { REQUEST_TYPES, TRIAGE_TIERS, type ApprovalPolicyDto } from '@shared';
import { Field } from '../components/ui';
import { Bi } from '../i18n/Bi';

type Props = {
  value: ApprovalPolicyDto;
  fields: Record<string, string>;
  onChange: (next: ApprovalPolicyDto) => void;
};

const toggle = <T extends string>(list: T[], item: T, on: boolean): T[] => (on ? [...new Set([...list, item])] : list.filter((x) => x !== item));

/**
 * The owner's switch for the AI approving routine requests of a project on their behalf (ADR 0028). Requests that
 * touch money, security, permissions, releases, customer data, legal or strategy always wait for the owner.
 */
export function AutoApproveFields({ value, fields, onChange }: Props) {
  const off = !value.enabled;
  return (
    <fieldset className="policy-box">
      <legend><Bi k="aa.title" /></legend>
      {value.globally_off && <div className="hint" role="status"><Bi k="aa.globalOff" /></div>}
      <label className="row">
        <input type="checkbox" checked={value.enabled} onChange={(e) => onChange({ ...value, enabled: e.target.checked })} />
        <Bi k="aa.enable" />
      </label>
      <div className="hint">
        <Bi k="aa.rules" />
      </div>
      <div className="grid-2">
        <Field label={<Bi k="aa.tiers" />} error={fields.tiers}>
          <div className="row">
            {TRIAGE_TIERS.map((tier) => (
              <label key={tier} className="row">
                <input type="checkbox" disabled={off} checked={value.tiers.includes(tier)} onChange={(e) => onChange({ ...value, tiers: toggle(value.tiers, tier, e.target.checked) })} />
                <Bi k={`triageTier.${tier}`} />
              </label>
            ))}
          </div>
        </Field>
        <Field label={<Bi k="aa.maxHours" />} error={fields.max_hours}>
          <input className="input num" type="number" min={0.5} max={40} step={0.5} disabled={off} value={value.max_hours}
            onChange={(e) => onChange({ ...value, max_hours: Number(e.target.value) })} />
        </Field>
      </div>
      <Field label={<Bi k="aa.exclude" />} optional error={fields.exclude_types}>
        <div className="row">
          {REQUEST_TYPES.map((type) => (
            <label key={type} className="row">
              <input type="checkbox" disabled={off} checked={value.exclude_types.includes(type)} onChange={(e) => onChange({ ...value, exclude_types: toggle(value.exclude_types, type, e.target.checked) })} />
              <Bi k={`type.${type}`} />
            </label>
          ))}
        </div>
      </Field>
    </fieldset>
  );
}
