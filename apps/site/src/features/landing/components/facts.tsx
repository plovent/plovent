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
						$1.86<StatUnit>/M</StatUnit>
					</>
				}
			>
				What Cloudflare billed to take in a million events, queue included, in a load test of the
				real path.
			</Stat>
			<Stat figure="Apache-2.0">
				Everything you need to run it yourself, not a trial. Only the code for running it as a
				service for others, in commercial/, is licensed apart.
			</Stat>
		</StatGrid>
	);
}
