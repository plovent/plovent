import { createFileRoute } from "@tanstack/react-router";
import { ProductPage } from "../../features/products/products.tsx";
export const Route = createFileRoute("/products/$product")({ component: Screen });
function Screen() {
	return <ProductPage product={Route.useParams().product} />;
}
