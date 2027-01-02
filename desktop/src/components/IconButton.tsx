import React from 'react';

export interface IconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'children'> {
  ariaLabel: string;
  title?: string;
  children: React.ReactNode;
  ref?: React.Ref<HTMLButtonElement>;
}

function markDecorativeIcons(nodes: React.ReactNode): React.ReactNode {
  return React.Children.map(nodes, (child) => {
    if (!React.isValidElement(child)) {
      return child;
    }
    if (child.type === React.Fragment) {
      const fragProps = child.props as { children?: React.ReactNode };
      return <React.Fragment>{markDecorativeIcons(fragProps.children)}</React.Fragment>;
    }
    return React.cloneElement(
      child as React.ReactElement<{ 'aria-hidden'?: boolean | 'true' | 'false' }>,
      { 'aria-hidden': 'true' },
    );
  });
}

export function IconButton({
  ariaLabel,
  title,
  type = 'button',
  children,
  ref,
  ...rest
}: IconButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      {...rest}
    >
      {markDecorativeIcons(children)}
    </button>
  );
}
