import { cx } from "../lib/cx.ts";

/**
 * A product's mark beside its name, as a comparison names it: Plovent's, and the
 * other products' own, shown nominatively and unaltered, each a file under
 * public/logos. `dark` is the version its owner gives for dark backgrounds.
 * `wide` is a lockup, the mark and the name together, standing in for the name.
 */
export function BrandMark({
	src,
	dark,
	wide = false,
	alt = "",
}: {
	src: string;
	dark?: string;
	wide?: boolean;
	alt?: string;
}) {
	const size = wide ? "h-5 w-auto" : "size-5 object-contain";
	return (
		<>
			<img
				className={cx(size, dark && "brand-light")}
				src={src}
				alt={alt}
				width={wide ? 114 : 20}
				height={20}
			/>
			{dark && (
				<img
					className={cx(size, "brand-dark")}
					src={dark}
					alt={alt}
					width={wide ? 114 : 20}
					height={20}
				/>
			)}
		</>
	);
}
