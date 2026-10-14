import { Stat, StatGrid, StatUnit } from "../../../components/stat.tsx";

/** What is true about plovent today, in numbers the repository backs. */
export function Facts() {
	return (
		<StatGrid>
			<Stat label="SDKs" figure="8">
				PostHog SDKs recorded under PostHog&apos;s own compliance contracts, replayed on every test
				run.
			</Stat>
			<Stat
				label="Freshness"
				figure={
					<>
						≤ 5 <StatUnit>min</StatUnit>
					</>
				}
			>
				How far behind a dashboard number can be. Set by the pipeline&apos;s roll, and said up
				front.
			</Stat>
			<Stat
				label="Person state"
				figure={
					<>
						$1.53<StatUnit>/mo</StatUnit>
					</>
				}
			>
				Durable Object cost at 100M events a month on the mixed traffic profile, from the bench.
			</Stat>
			<Stat label="License" figure="Apache-2.0">
				The self-deployed build is the whole product, not a trial.
			</Stat>
		</StatGrid>
	);
}
