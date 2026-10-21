import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AddressForm } from "./signup/AddressForm.tsx";

createRoot(document.getElementById("root") as HTMLElement).render(
	<StrictMode>
		<AddressForm onSubmit={() => {}} />
	</StrictMode>,
);
