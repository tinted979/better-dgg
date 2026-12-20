import { getContext, isTopFrame } from "./context";
import { features } from "./features";
import { startFeatures } from "./features/runner";
import { registerMenu } from "./menu";

startFeatures(features, getContext());

// Chat on bigscreen is an iframe; registering in every frame would duplicate menu entries.
if (isTopFrame()) registerMenu(features);
