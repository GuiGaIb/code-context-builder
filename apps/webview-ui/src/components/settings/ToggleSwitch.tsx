export interface ToggleSwitchProps {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: (next: boolean) => void;
}

export function ToggleSwitch(props: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.ariaLabel}
      disabled={props.disabled}
      className={`ccb-toggle-switch ${props.checked ? 'is-checked' : ''} ${props.disabled ? 'is-disabled' : ''}`}
      onClick={() => {
        if (!props.disabled) {
          props.onChange(!props.checked);
        }
      }}
    >
      <span className="ccb-toggle-thumb" />
    </button>
  );
}
