import type { ImageSourcePropType } from "react-native";
import type { AvatarKey } from "@codecast/org/orgAvatars";
import bear from "../assets/images/avatars/bear.webp";
import crane from "../assets/images/avatars/crane.webp";
import elephant from "../assets/images/avatars/elephant.webp";
import fox from "../assets/images/avatars/fox.webp";
import frog from "../assets/images/avatars/frog.webp";
import goat from "../assets/images/avatars/goat.webp";
import hare from "../assets/images/avatars/hare.webp";
import hedgehog from "../assets/images/avatars/hedgehog.webp";
import koala from "../assets/images/avatars/koala.webp";
import lynx from "../assets/images/avatars/lynx.webp";
import moth from "../assets/images/avatars/moth.webp";
import octopus from "../assets/images/avatars/octopus.webp";
import otter from "../assets/images/avatars/otter.webp";
import owl from "../assets/images/avatars/owl.webp";
import penguin from "../assets/images/avatars/penguin.webp";
import raccoon from "../assets/images/avatars/raccoon.webp";
import robin from "../assets/images/avatars/robin.webp";
import seal from "../assets/images/avatars/seal.webp";
import snail from "../assets/images/avatars/snail.webp";
import squirrel from "../assets/images/avatars/squirrel.webp";
import stag from "../assets/images/avatars/stag.webp";
import swan from "../assets/images/avatars/swan.webp";
import toucan from "../assets/images/avatars/toucan.webp";
import whale from "../assets/images/avatars/whale.webp";

export const AVATAR_SOURCES = {
  fox,
  owl,
  otter,
  crane,
  bear,
  hare,
  moth,
  whale,
  hedgehog,
  stag,
  raccoon,
  penguin,
  seal,
  lynx,
  octopus,
  toucan,
  frog,
  goat,
  swan,
  snail,
  elephant,
  koala,
  squirrel,
  robin,
} as unknown as Record<AvatarKey, ImageSourcePropType>;
