import os
from ultralytics import YOLO

def main():
    model = YOLO("yolo11s-pose.pt")
    results = model.train(
        data=os.path.join(os.path.dirname(os.path.abspath(__file__)), "dataset_v2/data.yaml"),
        epochs=180,
        imgsz=640,
        batch=16,
        device="mps",
        project=os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs"),
        name="jp_aircraft_pose_v2",
        exist_ok=True,
        patience=45,
        mosaic=0.0,
        mixup=0.0,
        degrees=6.0,
        translate=0.10,
        scale=0.22,
        fliplr=0.5,
        hsv_h=0.015,
        hsv_s=0.35,
        hsv_v=0.35,
        pose=24.0,
        kobj=2.0,
        verbose=True,
    )
    print("TRAIN_V2_DONE:", results.save_dir)

if __name__ == "__main__":
    main()
