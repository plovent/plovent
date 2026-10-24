import { Stat, StatGrid, StatUnit } from "../../../components/stat.tsx";
import { Tweak } from "../../../components/tweak.tsx";

/** What is true about Plovent today, in numbers the repository backs. */
export function Facts() {
	return (
		<StatGrid>
			<Stat
				figure={
					<>
						≤ 5 <StatUnit>min</StatUnit>
					</>
				}
			>
				<Tweak as="span" slot="facts-roll">
					{(variant, { landed }) =>
						variant === 0
							? "How far behind a dashboard number can be. Set by the pipeline's roll, and said up front."
							: `How far behind a dashboard number can be. Here it's 5 s, and ${landed} of your events have landed.`
					}
				</Tweak>
			</Stat>
			<Stat
				figure={
					<>
						$1.53<StatUnit>/mo</StatUnit>
					</>
				}
			>
				Durable Object cost at 100M events a month on the mixed traffic profile, from the bench.
			</Stat>
			<Stat figure="Apache-2.0">The self-deployed build is the whole product, not a trial.</Stat>
		</StatGrid>
	);
}
