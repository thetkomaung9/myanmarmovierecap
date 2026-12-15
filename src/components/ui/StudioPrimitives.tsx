import React from 'react';

export type StudioButtonVariant = 'primary' | 'secondary' | 'ghost';
export type StudioStatusTone = 'success' | 'warning' | 'danger' | 'neutral';

interface StudioButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: StudioButtonVariant;
  compact?: boolean;
}

export const StudioButton: React.FC<StudioButtonProps> = ({
  variant = 'secondary',
  compact = false,
  className = '',
  children,
  ...rest
}) => {
  const variantClass =
    variant === 'primary'
      ? 'studio-btn-primary'
      : variant === 'ghost'
      ? 'studio-btn-ghost'
      : 'studio-btn-secondary';
  const sizeClass = compact ? 'px-2.5 py-1.5 text-[12px]' : 'px-3 py-1.5 text-[13px]';
  return (
    <button
      {...rest}
      className={`${variantClass} ${sizeClass} inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer ${className}`}
    >
      {children}
    </button>
  );
};

interface StudioStatusDotProps {
  tone?: StudioStatusTone;
  label: string;
  className?: string;
}

export const StudioStatusDot: React.FC<StudioStatusDotProps> = ({
  tone = 'neutral',
  label,
  className = '',
}) => {
  const dotColor =
    tone === 'success'
      ? 'bg-[#3FB37F]'
      : tone === 'warning'
      ? 'bg-[#D9A23A]'
      : tone === 'danger'
      ? 'bg-[#E5534B]'
      : 'bg-[#6B7079]';

  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[11px] text-[#9A9EA6] whitespace-nowrap ${className}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotColor}`} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
};

interface BilingualLabelProps {
  en: string;
  mm?: string;
  stacked?: boolean;
  className?: string;
  mmClassName?: string;
}

export const BilingualLabel: React.FC<BilingualLabelProps> = ({
  en,
  mm,
  stacked = false,
  className = '',
  mmClassName = '',
}) => {
  if (!mm) return <span className={className}>{en}</span>;
  if (stacked) {
    return (
      <span className={`flex flex-col ${className}`}>
        <span>{en}</span>
        <span className={`text-[#6B7079] font-myanmar ${mmClassName}`}>{mm}</span>
      </span>
    );
  }
  return (
    <span className={className}>
      <span>{en}</span>
      <span className="text-[#6B7079]" aria-hidden="true">
        {' · '}
      </span>
      <span className={`text-[#9A9EA6] font-myanmar ${mmClassName}`}>{mm}</span>
    </span>
  );
};
