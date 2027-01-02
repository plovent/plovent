import { createFileRoute } from "@tanstack/react-router";
import { Products } from "../../features/products/products.tsx";
export const Route = createFileRoute("/products/")({ component: Products });
